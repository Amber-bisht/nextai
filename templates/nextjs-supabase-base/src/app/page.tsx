export default function HomePage() {
  return (
    <main className="min-h-screen flex items-center justify-center p-8">
      <div className="max-w-md text-center space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">
          App Ready
        </h1>
        <p className="text-sm text-[var(--app-muted)]">
          Next.js App Router + Tailwind v4 + Supabase SSR base template.
        </p>
      </div>
    </main>
  );
}
