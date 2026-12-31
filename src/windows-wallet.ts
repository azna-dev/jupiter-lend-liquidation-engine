import { execFileSync } from "node:child_process";
import { join } from "node:path";
export function windowsWalletBytes(input: Buffer, operation: "Protect" | "Unprotect") {
    if (process.platform !== "win32")
        throw Error("Windows user protection requires Windows");
    if (input.length === 0 || input.length > 65536)
        throw Error("Unexpected wallet size");
    const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $buffer = New-Object System.IO.MemoryStream
    [Console]::OpenStandardInput().CopyTo($buffer)
    $inputBytes = $buffer.ToArray()
    try {
      $result = [Security.Cryptography.ProtectedData]::${operation}($inputBytes, $null, 'CurrentUser')
      [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
    } finally {
      [Array]::Clear($inputBytes, 0, $inputBytes.Length)
      if ($result) { [Array]::Clear($result, 0, $result.Length) }
      $buffer.Dispose()
    }`;
    const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
        return execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
            input, windowsHide: true, timeout: 15000, maxBuffer: 65536, stdio: ["pipe", "pipe", "ignore"],
        });
    }
    catch {
        throw Error("Windows could not process the wallet under this user profile");
    }
}
