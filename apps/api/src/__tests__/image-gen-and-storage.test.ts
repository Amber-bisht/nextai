import { afterEach, describe, expect, test } from "bun:test";
import { setImageGeneratorForTests } from "../harness/image-gen";
import { executeCodingTool, syncUploadedAssetsToSandboxAndStorage } from "../harness/tools";
import { ensureSupabaseStorageBucket } from "../infra/supabase";
import { makeGitFakeSandbox } from "./harness-fakes";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const realFetch = globalThis.fetch;

afterEach(() => {
  setImageGeneratorForTests(null);
  globalThis.fetch = realFetch;
});

describe("Nano Banana generateImage tool, Supabase Storage upload, and image.json", () => {
  test("placement='static' writes public/assets/<file> and records { title, url } in public/assets/image.json", async () => {
    setImageGeneratorForTests(async () => ({
      buffer: PNG_MAGIC,
      ext: "png",
      mimeType: "image/png",
    }));

    const { sandbox, files } = makeGitFakeSandbox({});
    const out = await executeCodingTool(
      sandbox,
      "generateImage",
      JSON.stringify({
        title: "brand logo",
        placement: "static",
        filename: "logo.png",
        prompt: "Minimal gold geometric hexagon mark on dark background",
        aspectRatio: "1:1",
      }),
    );

    const parsed = JSON.parse(out) as { title: string; url: string; placement: string };
    expect(parsed).toMatchObject({ title: "brand logo", url: "/assets/logo.png", placement: "static" });
    expect(files.has("public/assets/logo.png")).toBe(true);

    const registry = JSON.parse(files.get("public/assets/image.json") ?? "[]") as Array<{
      title: string;
      url: string;
    }>;
    expect(registry).toEqual([{ title: "brand logo", url: "/assets/logo.png" }]);
  });

  test("placement='storage' uploads to user Supabase Storage and writes public URL into public/assets/image.json", async () => {
    setImageGeneratorForTests(async () => ({
      buffer: PNG_MAGIC,
      ext: "png",
      mimeType: "image/png",
    }));

    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const { sandbox, files } = makeGitFakeSandbox({});
    const out = await executeCodingTool(
      sandbox,
      "generateImage",
      JSON.stringify({
        title: "classic linen shirt",
        placement: "storage",
        filename: "linen-shirt.png",
        prompt: "Studio product photo of folded oatmeal linen shirt",
        bucket: "products",
      }),
      undefined,
      undefined,
      {
        supabase: {
          url: "https://demo-proj.supabase.co",
          serviceRoleKey: "sb_service_key_test",
        },
      },
    );

    const expectedUrl = "https://demo-proj.supabase.co/storage/v1/object/public/products/generated/linen-shirt.png";
    const parsed = JSON.parse(out) as { title: string; url: string; placement: string };
    expect(parsed).toMatchObject({ title: "classic linen shirt", url: expectedUrl, placement: "storage" });
    expect(files.has("public/assets/linen-shirt.png")).toBe(false);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://demo-proj.supabase.co/storage/v1/bucket",
      "POST https://demo-proj.supabase.co/storage/v1/object/products/generated/linen-shirt.png",
    ]);

    const registry = JSON.parse(files.get("public/assets/image.json") ?? "[]") as Array<{
      title: string;
      url: string;
    }>;
    expect(registry).toEqual([{ title: "classic linen shirt", url: expectedUrl }]);
  });

  test("blocks AI hand-written public/assets/*.svg via writeFile while allowing uploaded user SVGs", async () => {
    const { sandbox, files } = makeGitFakeSandbox({});
    const blocked = await executeCodingTool(
      sandbox,
      "writeFile",
      JSON.stringify({ path: "public/assets/logo.svg", content: "<svg></svg>" }),
    );
    expect(blocked).toContain("Do not hand-write SVG assets under public/assets/");
    expect(files.has("public/assets/logo.svg")).toBe(false);

    const allowed = await executeCodingTool(
      sandbox,
      "writeFile",
      JSON.stringify({ path: "public/assets/logo.svg", content: "<svg></svg>" }),
      undefined,
      undefined,
      { uploadedAssetPaths: new Set(["public/assets/logo.svg"]) },
    );
    expect(allowed.startsWith("Wrote public/assets/logo.svg")).toBe(true);
  });

  test("syncUploadedAssetsToSandboxAndStorage uploads user logo to Supabase Storage and falls back cleanly in Skip-DB mode", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;

    const supaBox = makeGitFakeSandbox({});
    const supaEntries = await syncUploadedAssetsToSandboxAndStorage({
      sandbox: supaBox.sandbox,
      assets: [{ filename: "logo.png", base64: PNG_MAGIC.toString("base64"), mimeType: "image/png" }],
      runId: "run-logo-1",
      env: {
        NEXT_PUBLIC_SUPABASE_URL: "https://demo-proj.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY: "sb_service_key_test",
      },
    });
    expect(supaEntries).toEqual([
      {
        title: "brand logo",
        url: "https://demo-proj.supabase.co/storage/v1/object/public/brand-assets/run-logo-1/logo.png",
      },
    ]);
    expect(supaBox.files.has("public/assets/logo.png")).toBe(true);
    expect(JSON.parse(supaBox.files.get("public/assets/image.json") ?? "[]")).toEqual(supaEntries);

    const skipBox = makeGitFakeSandbox({});
    const skipEntries = await syncUploadedAssetsToSandboxAndStorage({
      sandbox: skipBox.sandbox,
      assets: [{ filename: "logo.png", base64: PNG_MAGIC.toString("base64"), mimeType: "image/png" }],
      runId: "run-logo-2",
      env: {},
    });
    expect(skipEntries).toEqual([{ title: "brand logo", url: "/assets/logo.png" }]);
    expect(JSON.parse(skipBox.files.get("public/assets/image.json") ?? "[]")).toEqual(skipEntries);
  });

  test("ensureSupabaseStorageBucket upgrades an existing private bucket (409) to public when isPublic=true", async () => {
    const calls: Array<{ method: string; url: string; body: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const url = String(input);
      calls.push({ method, url, body: String(init?.body ?? "") });
      if (method === "POST") {
        return new Response(JSON.stringify({ statusCode: "409", message: "The resource already exists" }), {
          status: 409,
        });
      }
      return new Response(JSON.stringify({ message: "Successfully updated" }), { status: 200 });
    }) as unknown as typeof fetch;

    await ensureSupabaseStorageBucket("https://demo-proj.supabase.co", "sb_service_key_test", "product-images", true);
    expect(calls).toEqual([
      {
        method: "POST",
        url: "https://demo-proj.supabase.co/storage/v1/bucket",
        body: JSON.stringify({ id: "product-images", name: "product-images", public: true }),
      },
      {
        method: "PUT",
        url: "https://demo-proj.supabase.co/storage/v1/bucket/product-images",
        body: JSON.stringify({ id: "product-images", name: "product-images", public: true }),
      },
    ]);
  });
});
