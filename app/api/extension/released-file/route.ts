import { NextResponse } from "next/server"
import { authenticateExtension } from "@/lib/supabase/extension-auth"

export async function GET(request: Request) {
  const auth = await authenticateExtension(request)
  if ("response" in auth) return auth.response

  const incidentId = new URL(request.url).searchParams.get("incidentId") ?? ""
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(incidentId)) {
    return NextResponse.json({ error: "Provide a valid incident ID." }, { status: 400 })
  }

  const { data: incident, error: incidentError } = await auth.supabase
    .from("block_incidents")
    .select("id, file_name, sha256, status")
    .eq("id", incidentId)
    .eq("user_id", auth.user.id)
    .maybeSingle()

  if (incidentError) {
    return NextResponse.json({ error: `Unable to load the released file: ${incidentError.message}` }, { status: 500 })
  }
  if (!incident) {
    return NextResponse.json({ error: "The incident was not found for this account." }, { status: 404 })
  }
  if (incident.status !== "released") {
    return NextResponse.json({ error: "An administrator must approve this file before it can be downloaded." }, { status: 403 })
  }

  const { data: approvals, error: approvalError } = await auth.supabase
    .from("unquarantine_requests")
    .select("id")
    .eq("incident_id", incident.id)
    .eq("user_id", auth.user.id)
    .eq("status", "approved")
    .limit(1)

  if (approvalError) {
    return NextResponse.json({ error: `Unable to verify the release approval: ${approvalError.message}` }, { status: 500 })
  }
  if (!approvals?.length) {
    return NextResponse.json({ error: "No administrator-approved release request was found for this file." }, { status: 403 })
  }

  return NextResponse.json(
    {
      fileName: incident.file_name,
      sha256: incident.sha256.toLowerCase(),
    },
    { headers: { "Cache-Control": "no-store" } },
  )
}
