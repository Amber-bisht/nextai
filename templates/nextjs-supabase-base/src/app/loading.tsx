export default function Loading() {
  return (
    <main className="min-h-screen flex items-center justify-center p-8" aria-busy="true">
      <div className="flex items-center gap-3 text-sm text-[var(--app-muted)]" role="status">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-[var(--app-border)] border-t-[var(--app-accent)]" />
        Loading...
      </div>
    </main>
  );
}
