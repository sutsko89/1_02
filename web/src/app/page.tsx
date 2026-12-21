"use client";

import dynamic from "next/dynamic";

const App = dynamic(() => import("@/components/App").then((m) => m.App), {
  loading: () => (
    <div className="flex h-dvh items-center justify-center bg-bg">
      <div className="text-center">
        <div className="mx-auto mb-3 h-10 w-10 animate-spin rounded-full border-4 border-surface-2 border-t-emerald-600" />
        <p className="text-sm text-muted">Казначей загружается…</p>
      </div>
    </div>
  ),
  ssr: false,
});

export default function Page() {
  return <App />;
}
