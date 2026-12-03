"use client"

import dynamic from "next/dynamic"

const HubDashboard = dynamic(
  () => import("@/components/hub-dashboard").then((module) => module.HubDashboard),
  {
    ssr: false,
    loading: () => (
      <main className="mx-auto w-full max-w-7xl px-4 py-12">
        <p className="text-center text-sm text-muted-foreground">Загрузка интерфейса…</p>
      </main>
    ),
  },
)

export function HubDashboardShell() {
  return <HubDashboard />
}
