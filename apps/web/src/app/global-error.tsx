"use client";

// Replaces the root layout when the layout itself throws, so it renders its own document
// and cannot rely on globals.css; styles are inline.
export default function GlobalError({
  retry,
  reset,
}: {
  error: unknown;
  retry?: () => void;
  reset?: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#08090B",
          color: "#F5F3EF",
          fontFamily: "system-ui, sans-serif",
        }}
      >
        <title>next-amber — error</title>
        <div
          role="alert"
          style={{
            maxWidth: 420,
            padding: 24,
            borderRadius: 16,
            border: "1px solid #1B1E24",
            background: "#0F1115",
          }}
        >
          <h1 style={{ fontSize: 16, margin: "0 0 8px" }}>The Studio hit an error</h1>
          <p style={{ fontSize: 12, color: "#9CA3AF", margin: "0 0 16px" }}>
            Your projects are not affected. Reload to continue.
          </p>
          <button
            type="button"
            onClick={() => (retry ?? reset)?.()}
            style={{
              padding: "8px 16px",
              borderRadius: 8,
              border: 0,
              background: "#FFC900",
              color: "#08090B",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
