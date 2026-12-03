using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

internal static class NativeHost
{
    private const int MaxMessageBytes = 1024 * 1024;
    private static readonly Guid DownloadsFolderId = new Guid("374DE290-123F-4565-9164-39C4925E467B");
    private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer();

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetKnownFolderPath(
        ref Guid folderId,
        uint flags,
        IntPtr token,
        out IntPtr path);

    public static int Main()
    {
        Stream input = Console.OpenStandardInput();
        Stream output = Console.OpenStandardOutput();

        while (true)
        {
            byte[] header = ReadExact(input, 4, true);
            if (header == null) return 0;

            int length = BitConverter.ToInt32(header, 0);
            if (length <= 0 || length > MaxMessageBytes) return 1;

            byte[] payload = ReadExact(input, length, false);
            if (payload == null) return 1;

            Dictionary<string, object> response;
            try
            {
                var request = Serializer.Deserialize<Dictionary<string, object>>(
                    Encoding.UTF8.GetString(payload));
                response = Handle(request);
            }
            catch (Exception error)
            {
                response = Failure(error.Message);
            }

            byte[] responseBytes = Encoding.UTF8.GetBytes(Serializer.Serialize(response));
            output.Write(BitConverter.GetBytes(responseBytes.Length), 0, 4);
            output.Write(responseBytes, 0, responseBytes.Length);
            output.Flush();
        }
    }

    private static Dictionary<string, object> Handle(Dictionary<string, object> request)
    {
        if (request == null) return Failure("Invalid native host request.");
        string operation = GetString(request, "operation");
        string path = GetString(request, "path");

        if (operation == "hash")
        {
            string downloads = GetDownloadsPath();
            string safePath = ValidateDownloadPath(path, downloads);
            var result = new Dictionary<string, object>
            {
                { "ok", true },
                { "sha256", HashFile(safePath) },
                { "fileName", Path.GetFileName(safePath) },
                { "size", new FileInfo(safePath).Length }
            };
            return result;
        }

        if (operation == "quarantine")
        {
            string expectedHash = GetString(request, "sha256").ToLowerInvariant();
            if (!IsSha256(expectedHash)) return Failure("The expected file hash is invalid.");
            return Quarantine(path, expectedHash);
        }

        if (operation == "prepare-download")
        {
            string expectedHash = GetString(request, "sha256");
            if (!IsSha256(expectedHash)) return Failure("The expected file hash is invalid.");
            return PrepareDownload(expectedHash.ToLowerInvariant(), GetString(request, "fileName"));
        }

        return Failure("Unsupported native host operation.");
    }

    private static string GetDownloadsPath()
    {
        IntPtr pathPointer;
        Guid folderId = DownloadsFolderId;
        int result = SHGetKnownFolderPath(ref folderId, 0, IntPtr.Zero, out pathPointer);
        if (result != 0) Marshal.ThrowExceptionForHR(result);

        try
        {
            return Path.GetFullPath(Marshal.PtrToStringUni(pathPointer));
        }
        finally
        {
            Marshal.FreeCoTaskMem(pathPointer);
        }
    }

    private static string ValidateDownloadPath(string path, string downloads)
    {
        if (String.IsNullOrWhiteSpace(path)) throw new InvalidOperationException("The download path is missing.");

        string fullPath = Path.GetFullPath(path);
        string root = downloads.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string prefix = root + Path.DirectorySeparatorChar;
        if (!fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("For safety, only files inside your Downloads folder can be scanned.");
        }
        if (!File.Exists(fullPath)) throw new FileNotFoundException("The completed download could not be found.");

        string currentPath = Path.GetDirectoryName(fullPath);
        while (!String.Equals(currentPath, root, StringComparison.OrdinalIgnoreCase))
        {
            var directory = new DirectoryInfo(currentPath);
            if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("The download uses a missing or linked folder and was not scanned.");
            }
            currentPath = directory.Parent == null ? null : directory.Parent.FullName;
            if (currentPath == null)
            {
                throw new InvalidOperationException("The download is outside your Downloads folder.");
            }
        }

        FileAttributes attributes = File.GetAttributes(fullPath);
        if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
        {
            throw new InvalidOperationException("Folders and linked files are not scanned.");
        }
        return fullPath;
    }

    private static string HashFile(string path)
    {
        using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha256 = SHA256.Create())
        {
            return ToHex(sha256.ComputeHash(stream));
        }
    }

    private static Dictionary<string, object> Quarantine(string path, string expectedHash)
    {
        string downloads = GetDownloadsPath();
        string source = ValidateDownloadPath(path, downloads);
        string staging = Path.Combine(
            Path.GetDirectoryName(source),
            ".aethelguard-" + Guid.NewGuid().ToString("N") + ".tmp");
        string quarantineDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Aethelguard",
            "Quarantine");
        string temporaryCopy = null;
        bool staged = false;
        bool finalCopyCreated = false;
        string finalPath = null;

        try
        {
            if (!String.Equals(HashFile(source), expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("The downloaded file changed after scanning; it was not quarantined.");
            }

            File.Move(source, staging);
            staged = true;
            if (!String.Equals(HashFile(staging), expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("The download changed during quarantine; it was not removed.");
            }

            Directory.CreateDirectory(quarantineDirectory);
            temporaryCopy = Path.Combine(quarantineDirectory, Guid.NewGuid().ToString("N") + ".tmp");
            using (var input = new FileStream(staging, FileMode.Open, FileAccess.Read, FileShare.None))
            using (var output = new FileStream(temporaryCopy, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                input.CopyTo(output);
            }

            if (!String.Equals(HashFile(temporaryCopy), expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("The quarantine copy did not match the scanned file.");
            }

            string name = Path.GetFileName(source) + "." + Guid.NewGuid().ToString("N") + ".aethelguard-quarantined";
            finalPath = Path.Combine(quarantineDirectory, name);
            File.Move(temporaryCopy, finalPath);
            temporaryCopy = null;
            finalCopyCreated = true;
            File.Delete(staging);
            staged = false;

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "quarantined", true },
                { "quarantinedName", name },
                { "originalRemoved", true }
            };
        }
        catch
        {
            if (temporaryCopy != null && File.Exists(temporaryCopy)) File.Delete(temporaryCopy);

            if (staged && File.Exists(staging))
            {
                if (!File.Exists(source))
                {
                    File.Move(staging, source);
                }
                else
                {
                    throw new IOException(
                        finalCopyCreated
                            ? "A quarantine copy was created, but the original download could not be removed or restored."
                            : "Quarantine failed and the original download could not be restored.");
                }
            }

            if (finalCopyCreated)
            {
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "quarantined", true },
                    { "quarantinedName", Path.GetFileName(finalPath) },
                    { "originalRemoved", false },
                    { "warning", "A quarantine copy was created, but the original download remains in Downloads." }
                };
            }
            throw;
        }
    }

    private static Dictionary<string, object> PrepareDownload(string expectedHash, string requestedName)
    {
        string quarantineDirectory = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Aethelguard",
            "Quarantine");
        if (!Directory.Exists(quarantineDirectory))
        {
            throw new FileNotFoundException("The quarantined file was not found on this computer.");
        }

        string quarantinedPath = null;
        foreach (string candidate in Directory.GetFiles(quarantineDirectory))
        {
            if (!candidate.EndsWith(".aethelguard-quarantined", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            FileAttributes attributes = File.GetAttributes(candidate);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            {
                continue;
            }
            if (String.Equals(HashFile(candidate), expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                quarantinedPath = candidate;
                break;
            }
        }
        if (quarantinedPath == null)
        {
            throw new FileNotFoundException("The approved quarantined file was not found on this computer.");
        }

        string downloadName = SafeDownloadFileName(requestedName);
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int port = ((IPEndPoint)listener.LocalEndpoint).Port;
        string token = CreateDownloadToken();

        var serverThread = new Thread(delegate()
        {
            ServeDownload(listener, token, quarantinedPath, expectedHash, downloadName);
        });
        serverThread.IsBackground = true;
        try
        {
            serverThread.Start();
        }
        catch
        {
            listener.Stop();
            throw;
        }

        return new Dictionary<string, object>
        {
            { "ok", true },
            { "url", "http://127.0.0.1:" + port + "/" + token }
        };
    }

    private static string SafeDownloadFileName(string value)
    {
        string name = Path.GetFileName(value ?? String.Empty);
        var builder = new StringBuilder(name.Length);
        foreach (char character in name)
        {
            if (Char.IsControl(character) || Array.IndexOf(Path.GetInvalidFileNameChars(), character) >= 0 ||
                character == '"' || character == '\'' || character == ';')
            {
                builder.Append('_');
            }
            else
            {
                builder.Append(character);
            }
        }

        name = builder.ToString().Trim().TrimEnd('.', ' ');
        if (String.IsNullOrWhiteSpace(name) || name == "." || name == "..")
        {
            name = "released-file";
        }

        string stem = name.Split('.')[0].ToUpperInvariant();
        if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" ||
            (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) ||
                                  stem.StartsWith("LPT", StringComparison.Ordinal)) &&
             stem[3] >= '1' && stem[3] <= '9'))
        {
            name = "_" + name;
        }
        return name;
    }

    private static string CreateDownloadToken()
    {
        byte[] bytes = new byte[32];
        using (var random = new RNGCryptoServiceProvider())
        {
            random.GetBytes(bytes);
        }
        return ToHex(bytes);
    }

    private static void ServeDownload(
        TcpListener listener,
        string token,
        string path,
        string expectedHash,
        string downloadName)
    {
        TcpClient client = null;
        NetworkStream stream = null;
        bool responseStarted = false;
        try
        {
            listener.Server.ReceiveTimeout = 120000;
            bool authorized = false;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                client = listener.AcceptTcpClient();
                stream = client.GetStream();
                stream.ReadTimeout = 15000;
                if (IsAuthorizedDownloadRequest(stream, token))
                {
                    authorized = true;
                    break;
                }

                WriteHttpStatus(stream, 404, "Not Found");
                stream.Dispose();
                client.Dispose();
                stream = null;
                client = null;
            }
            if (!authorized)
            {
                return;
            }

            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var sha256 = SHA256.Create())
            {
                string actualHash = ToHex(sha256.ComputeHash(file));
                if (!String.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
                {
                    WriteHttpStatus(stream, 409, "File Changed");
                    responseStarted = true;
                    return;
                }

                file.Position = 0;
                string asciiName = AsciiFileName(downloadName);
                string header =
                    "HTTP/1.1 200 OK\r\n" +
                    "Content-Type: application/octet-stream\r\n" +
                    "Content-Length: " + file.Length.ToString(CultureInfo.InvariantCulture) + "\r\n" +
                    "Content-Disposition: attachment; filename=\"" + asciiName + "\"; filename*=UTF-8''" +
                    Uri.EscapeDataString(downloadName) + "\r\n" +
                    "Cache-Control: no-store\r\n" +
                    "X-Content-Type-Options: nosniff\r\n" +
                    "Connection: close\r\n\r\n";
                byte[] headerBytes = Encoding.ASCII.GetBytes(header);
                stream.Write(headerBytes, 0, headerBytes.Length);
                responseStarted = true;
                file.CopyTo(stream);
                stream.Flush();
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Released-file download server failed: " + error.GetType().Name);
            if (!responseStarted && stream != null)
            {
                try
                {
                    WriteHttpStatus(stream, 500, "Local Download Failed");
                }
                catch (IOException)
                {
                    Console.Error.WriteLine("Could not send the local download error response.");
                }
            }
        }
        finally
        {
            if (stream != null) stream.Dispose();
            if (client != null) client.Dispose();
            listener.Stop();
        }
    }

    private static bool IsAuthorizedDownloadRequest(NetworkStream stream, string token)
    {
        var requestBytes = new MemoryStream();
        byte[] buffer = new byte[1];
        while (requestBytes.Length < 16384)
        {
            int read = stream.Read(buffer, 0, 1);
            if (read == 0) return false;
            requestBytes.WriteByte(buffer[0]);
            byte[] current = requestBytes.GetBuffer();
            long length = requestBytes.Length;
            if (length >= 4 &&
                current[length - 4] == 13 && current[length - 3] == 10 &&
                current[length - 2] == 13 && current[length - 1] == 10)
            {
                string headers = Encoding.ASCII.GetString(current, 0, (int)length);
                string firstLine = headers.Split(new[] { "\r\n" }, StringSplitOptions.None)[0];
                string[] parts = firstLine.Split(' ');
                return parts.Length == 3 && parts[0] == "GET" &&
                    parts[1] == "/" + token &&
                    (parts[2] == "HTTP/1.1" || parts[2] == "HTTP/1.0");
            }
        }
        return false;
    }

    private static string AsciiFileName(string value)
    {
        var builder = new StringBuilder(value.Length);
        foreach (char character in value)
        {
            builder.Append(character >= 32 && character <= 126 ? character : '_');
        }
        return builder.ToString();
    }

    private static void WriteHttpStatus(NetworkStream stream, int status, string reason)
    {
        string response = "HTTP/1.1 " + status + " " + reason + "\r\n" +
            "Content-Length: 0\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n";
        byte[] bytes = Encoding.ASCII.GetBytes(response);
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush();
    }

    private static byte[] ReadExact(Stream stream, int count, bool allowCleanEnd)
    {
        byte[] buffer = new byte[count];
        int offset = 0;
        while (offset < count)
        {
            int read = stream.Read(buffer, offset, count - offset);
            if (read == 0)
            {
                if (allowCleanEnd && offset == 0) return null;
                return null;
            }
            offset += read;
        }
        return buffer;
    }

    private static string GetString(Dictionary<string, object> request, string key)
    {
        object value;
        return request.TryGetValue(key, out value) ? value as string : null;
    }

    private static bool IsSha256(string value)
    {
        if (value == null || value.Length != 64) return false;
        foreach (char character in value)
        {
            if (!((character >= '0' && character <= '9') ||
                  (character >= 'a' && character <= 'f') ||
                  (character >= 'A' && character <= 'F'))) return false;
        }
        return true;
    }

    private static string ToHex(byte[] bytes)
    {
        var builder = new StringBuilder(bytes.Length * 2);
        foreach (byte value in bytes) builder.Append(value.ToString("x2"));
        return builder.ToString();
    }

    private static Dictionary<string, object> Failure(string message)
    {
        return new Dictionary<string, object> { { "ok", false }, { "error", message } };
    }
}
