import { NextResponse } from "next/server"
import { promises as fs } from "node:fs"
import path from "node:path"
import { execSync } from "node:child_process"
import { guardDashboardRequest } from "@/lib/mcp-hub/api-guard"

export const dynamic = "force-dynamic"

function parseDriveLetters(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.trim().toUpperCase())
    .map((l) => (/^[A-Z]$/.test(l) ? l + ":" : l))
    .filter((l) => /^[A-Z]:$/.test(l))
    .map((l) => l + "\\")
}

function listWindowsDrives(): string[] {
  // Primary: PowerShell (wmic was removed in Windows 11 24H2+)
  try {
    const out = execSync(
      'powershell -NoProfile -NonInteractive -Command "(Get-PSDrive -PSProvider FileSystem).Name"',
      { encoding: "utf8", windowsHide: true },
    )
    const drives = parseDriveLetters(out)
    if (drives.length > 0) return drives
  } catch {
    // fall through
  }

  // Fallback: wmic (older Windows versions without PowerShell in PATH)
  try {
    const out = execSync("wmic logicaldisk get name", { encoding: "utf8", windowsHide: true })
    const drives = parseDriveLetters(out)
    if (drives.length > 0) return drives
  } catch {
    // fall through
  }

  return ["C:\\"]
}

export async function GET(request: Request) {
  const denied = await guardDashboardRequest(request)
  if (denied) return denied

  const { searchParams } = new URL(request.url)
  const dir = searchParams.get("path")

  // No path: list roots (drives on Windows, "/" on Unix)
  if (!dir) {
    if (process.platform === "win32") {
      return NextResponse.json({ current: null, parent: null, entries: listWindowsDrives() })
    }
    return NextResponse.json({ current: null, parent: null, entries: ["/"] })
  }

  const resolved = path.resolve(dir)
  try {
    const items = await fs.readdir(resolved, { withFileTypes: true })
    const dirs = items
      .filter((i) => i.isDirectory() && !i.name.startsWith("."))
      .map((i) => i.name)
      .sort((a, b) => a.localeCompare(b))
    const parent = path.dirname(resolved)
    return NextResponse.json({
      current: resolved,
      parent: parent === resolved ? null : parent,
      entries: dirs,
    })
  } catch {
    return NextResponse.json({ error: "Не удалось прочитать директорию" }, { status: 400 })
  }
}
