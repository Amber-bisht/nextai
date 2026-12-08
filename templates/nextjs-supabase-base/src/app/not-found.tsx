import Link from "next/link";

export default function NotFound() {
  return (
    <main className="min-h-screen flex items-center justify-center p-8">
      <div className="w-full max-w-md rounded-lg border border-[var(--app-border)] bg-[var(--app-surface)] p-6 space-y-4 text-center">
        <p className="text-sm font-medium text-[var(--app-muted)]">404</p>
        <h1 className="text-xl font-semibold tracking-tight">Page not found</h1>
        <p className="text-sm text-[var(--app-muted)]">
          The page you are looking for does not exist or has moved.
        </p>
        <Link
          href="/"
          className="inline-flex items-center justify-center rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-4 py-2 text-sm font-medium text-[var(--app-fg)] hover:bg-[var(--app-surface)]"
        >
          Back to home
        </Link>
      </div>
    </main>
  );
}
