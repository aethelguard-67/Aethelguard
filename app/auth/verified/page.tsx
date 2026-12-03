"use client"

import { useEffect } from "react"
import { useRouter } from "next/navigation"

export default function EmailVerifiedPage() {
  const router = useRouter()

  useEffect(() => {
    window.localStorage.setItem("aethelguard:email-verified", Date.now().toString())
    router.replace("/dashboard")
  }, [router])

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <p className="text-sm text-muted-foreground">Email verified. Opening your dashboard...</p>
    </main>
  )
}
