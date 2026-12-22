import { describe, expect, test } from "bun:test";
import {
  classifyApiStatus,
  classifyConsoleMessage,
  classifyDocumentStatus,
  classifyPageError,
  classifyResponse,
} from "../../../sandbox-vps/src/console-classifier";
import { buildJailerArgv, jailerConfigFromEnv, jailRootDir } from "../../../sandbox-vps/src/firecracker";
import {
  buildHostProtectionRuleSpecs,
  buildTapFirewallRules,
} from "../../../sandbox-vps/src/network-rules";
import { isValidRunId, parsePreviewHost, resolvePreviewRoute } from "../../../sandbox-vps/src/preview-proxy";
import { formatFailure } from "../../../sandbox-vps/src/playwright-runner";
import {
  AUDIT_VIEWPORTS,
  collectUiLayoutIssuesInPage,
  formatRouteSlug,
} from "../../../sandbox-vps/src/ui-layout-audit";

describe("TAP firewall rule builder (S2)", () => {
  const rules = buildTapFirewallRules("fc-tap-7", "172.22.7.2");
  const outRules = rules.setup.filter((r) => r[1] === "-A" && r[2] === rules.outChain).map((r) => r.slice(3).join(" "));

  test("drops guest traffic to private, link-local and CGNAT ranges, including other VMs (172.16/12)", () => {
    for (const cidr of ["169.254.0.0/16", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]) {
      expect(outRules).toContain(`-d ${cidr} -j DROP`);
    }
  });

  test("allows only the egress port allowlist, then drops everything else", () => {
    const accepts = outRules.filter((r) => r.endsWith("-j ACCEPT") && r.includes("--dport"));
    expect(accepts.sort()).toEqual(
      [
        "-p udp --dport 53 -j ACCEPT",
        "-p tcp --dport 53 -j ACCEPT",
        "-p tcp --dport 80 -j ACCEPT",
        "-p tcp --dport 443 -j ACCEPT",
        "-p tcp --dport 5432 -j ACCEPT",
        "-p tcp --dport 6543 -j ACCEPT",
      ].sort(),
    );
    expect(outRules[outRules.length - 1]).toBe("-j DROP");
    // Private-range drops come before any port accept.
    const lastDrop = outRules.indexOf("-d 100.64.0.0/10 -j DROP");
    const firstPortAccept = outRules.findIndex((r) => r.includes("--dport"));
    expect(lastDrop).toBeLessThan(firstPortAccept);
    expect(outRules[0]).toBe("-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT");
    expect(outRules).toContain("! -s 172.22.7.2 -j DROP");
  });

  test("inbound to the guest is established/related only", () => {
    const inRules = rules.setup.filter((r) => r[1] === "-A" && r[2] === rules.inChain).map((r) => r.slice(3).join(" "));
    expect(inRules).toEqual(["-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT", "-j DROP"]);
  });

  test("teardown removes exactly what setup added", () => {
    const createdChains = rules.setup.filter((r) => r[1] === "-N").map((r) => r[2]);
    const deletedChains = rules.teardown.filter((r) => r[1] === "-X").map((r) => r[2]);
    expect(deletedChains.sort()).toEqual(createdChains.sort());
    const jumps = rules.setup.filter((r) => r[1] === "-I").map((r) => [r[2], ...r.slice(4)].join(" "));
    const unjumps = rules.teardown.filter((r) => r[1] === "-D").map((r) => r.slice(2).join(" "));
    expect(unjumps.sort()).toEqual(jumps.sort());
    // Jumps are removed before the chains are flushed/deleted.
    const firstFlush = rules.teardown.findIndex((r) => r[1] === "-F");
    expect(rules.teardown.slice(0, firstFlush).every((r) => r[1] === "-D")).toBe(true);
  });

  test("rejects unexpected tap names and IPs", () => {
    expect(() => buildTapFirewallRules("eth0", "172.22.1.2")).toThrow();
    expect(() => buildTapFirewallRules("fc-tap-1; rm", "172.22.1.2")).toThrow();
    expect(() => buildTapFirewallRules("fc-tap-1", "not-an-ip")).toThrow();
  });

  test("host protection accepts established before dropping fc-tap+ traffic", () => {
    const specs = buildHostProtectionRuleSpecs().map((s) => s.join(" "));
    expect(specs).toEqual([
      "-i fc-tap+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "-i fc-tap+ -j DROP",
    ]);
  });
});

describe("run id validation (S12, Contract 2)", () => {
  test.each(["run-1a2b3c4d", "run-0f8e3c1a-1b2c-4d5e-8f90-123456789abc", "RUN-ABCDEFGH".toLowerCase()])(
    "accepts %p",
    (id) => {
      expect(isValidRunId(id)).toBe(true);
    },
  );
  test.each(["run-1234567", "run-../../etc", "run-abc def12", "vm-12345678", "run-abcdefgh.evil.com", "", 42, null])(
    "rejects %p",
    (id) => {
      expect(isValidRunId(id)).toBe(false);
    },
  );
});

describe("preview host routing (S13)", () => {
  const vms = [
    { vmId: "vm-a", runId: "run-aaaaaaaa", guestIp: "172.22.1.2", appPort: 3000, bootedAt: 1, destroying: false },
    { vmId: "vm-b-old", runId: "run-bbbbbbbb", guestIp: "172.22.2.2", appPort: 3000, bootedAt: 1, destroying: false },
    { vmId: "vm-b-new", runId: "run-bbbbbbbb", guestIp: "172.22.3.2", appPort: 3000, bootedAt: 5, destroying: false },
    { vmId: "vm-c", runId: "run-cccccccc", guestIp: "172.22.4.2", appPort: 3000, bootedAt: 1, destroying: true },
  ];
  const domain = "preview.example.com";

  test("parses only <runId>.<previewDomain>", () => {
    expect(parsePreviewHost("run-aaaaaaaa.preview.example.com", domain)).toBe("run-aaaaaaaa");
    expect(parsePreviewHost("RUN-AAAAAAAA.Preview.Example.com:443", domain)).toBe("run-aaaaaaaa");
    expect(parsePreviewHost("vps.example.com", domain)).toBeNull();
    expect(parsePreviewHost("preview.example.com", domain)).toBeNull();
    expect(parsePreviewHost("agent.preview.example.com", domain)).toBeNull();
    expect(parsePreviewHost("x.run-aaaaaaaa.preview.example.com", domain)).toBeNull();
    expect(parsePreviewHost("run-aaaaaaaa.preview.example.com.evil.net", domain)).toBeNull();
    expect(parsePreviewHost(undefined, domain)).toBeNull();
  });

  test("routes to the app port of a known VM only", () => {
    expect(resolvePreviewRoute("run-aaaaaaaa.preview.example.com", domain, vms)).toEqual({
      kind: "proxy",
      runId: "run-aaaaaaaa",
      vmId: "vm-a",
      target: "http://172.22.1.2:3000",
    });
    expect(resolvePreviewRoute("run-dddddddd.preview.example.com", domain, vms)).toEqual({
      kind: "unknown-run",
      runId: "run-dddddddd",
    });
    expect(resolvePreviewRoute("vps.example.com", domain, vms)).toEqual({ kind: "not-preview" });
  });

  test("picks the newest VM of a run and skips VMs being destroyed", () => {
    const b = resolvePreviewRoute("run-bbbbbbbb.preview.example.com", domain, vms);
    expect(b.kind === "proxy" && b.vmId).toBe("vm-b-new");
    expect(resolvePreviewRoute("run-cccccccc.preview.example.com", domain, vms).kind).toBe("unknown-run");
  });
});

describe("Playwright signal classifier (EF7)", () => {
  test("fails on hydration mismatches", () => {
    const v = classifyConsoleMessage({
      type: "error",
      text: "Warning: Text content did not match. Server: \"a\" Client: \"b\"",
    });
    expect(v.fail).toBe(true);
    expect(v.fail && v.kind).toBe("hydration");
    expect(classifyConsoleMessage({ type: "error", text: "Minified React error #418; visit ..." }).fail).toBe(true);
  });

  test("does not fail on Failed to load resource for guarded fetches or generic console errors", () => {
    expect(
      classifyConsoleMessage({ type: "error", text: "Failed to load resource: the server responded with a status of 401 (Unauthorized)" }).fail,
    ).toBe(false);
    expect(classifyConsoleMessage({ type: "warning", text: "something" }).fail).toBe(false);
  });

  test("uncaught page errors always fail", () => {
    const v = classifyPageError("TypeError: Cannot read properties of undefined (reading 'map')");
    expect(v.fail && v.kind).toBe("pageerror");
  });

  test("responses: static assets and broken images fail, 401/403/404 fetches and favicon do not", () => {
    expect(classifyResponse({ url: "http://x/_next/static/chunks/app.js", status: 404 }).fail).toBe(true);
    const brokenImg = classifyResponse({ url: "http://x/assets/hero.png", status: 404, resourceType: "image" });
    expect(brokenImg.fail).toBe(true);
    expect(brokenImg.fail && brokenImg.kind).toBe("broken-image");
    expect(classifyResponse({ url: "http://x/bucket/item.jpg", status: 403, resourceType: "image" }).fail).toBe(true);
    expect(classifyResponse({ url: "http://x/api/me", status: 401, resourceType: "fetch" }).fail).toBe(false);
    expect(classifyResponse({ url: "http://x/api/admin", status: 403, resourceType: "xhr" }).fail).toBe(false);
    expect(classifyResponse({ url: "http://x/api/item", status: 404, resourceType: "fetch" }).fail).toBe(false);
    expect(classifyResponse({ url: "http://x/favicon.ico", status: 404, resourceType: "image" }).fail).toBe(false);
    expect(classifyResponse({ url: "http://x/_next/static/chunks/app.js", status: 200 }).fail).toBe(false);
  });

  test("document and API status", () => {
    expect(classifyDocumentStatus(200).fail).toBe(false);
    expect(classifyDocumentStatus(500).fail).toBe(true);
    expect(classifyDocumentStatus(404).fail).toBe(true);
    expect(classifyDocumentStatus(0).fail).toBe(true);
    expect(classifyApiStatus(401).fail).toBe(false);
    expect(classifyApiStatus(404).fail).toBe(true);
    expect(classifyApiStatus(503).fail).toBe(true);
    expect(classifyApiStatus(null).fail).toBe(false);
  });
});

describe("optional jailer (S8)", () => {
  test("disabled unless FIRECRACKER_JAILER_BIN is set", () => {
    expect(jailerConfigFromEnv({})).toBeUndefined();
  });

  test("refuses root or missing uid/gid", () => {
    expect(() => jailerConfigFromEnv({ FIRECRACKER_JAILER_BIN: "/usr/local/bin/jailer" })).toThrow();
    expect(() =>
      jailerConfigFromEnv({ FIRECRACKER_JAILER_BIN: "/j", FIRECRACKER_JAILER_UID: "0", FIRECRACKER_JAILER_GID: "0" }),
    ).toThrow();
  });

  test("builds jailer argv and chroot path", () => {
    const cfg = jailerConfigFromEnv({
      FIRECRACKER_JAILER_BIN: "/usr/local/bin/jailer",
      FIRECRACKER_JAILER_UID: "10100",
      FIRECRACKER_JAILER_GID: "10100",
    })!;
    const argv = buildJailerArgv(cfg, "/usr/local/bin/firecracker", "abc-123");
    expect(argv.slice(0, 3)).toEqual(["/usr/local/bin/jailer", "--id", "abc-123"]);
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "--api-sock", "/run/firecracker.socket"]);
    expect(jailRootDir(cfg, "/usr/local/bin/firecracker", "abc-123")).toBe("/srv/jailer/firecracker/abc-123/root");
    expect(() => buildJailerArgv(cfg, "/usr/local/bin/firecracker", "bad/id")).toThrow();
  });
});

describe("UI layout audit & viewports", () => {
  test("audits desktop and mobile viewports and formats route slugs & failures", () => {
    expect(AUDIT_VIEWPORTS.map((v) => v.name)).toEqual(["desktop", "mobile"]);
    expect(formatRouteSlug("/")).toBe("home");
    expect(formatRouteSlug("/products/featured/")).toBe("products-featured");
    expect(formatFailure({ route: "/", kind: "broken-image", detail: "img 404" })).toContain("Broken image on /");
    expect(formatFailure({ route: "/", kind: "overflow", detail: "scrollWidth=480" })).toContain("Responsive layout overflow on /");
    expect(formatFailure({ route: "/", kind: "overlap", detail: "covered" })).toContain("Overlapping UI element on /");
  });

  test("collectUiLayoutIssuesInPage detects broken image, horizontal overflow culprit, and covered button", () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const makeEl = (tag: string, cls: string, rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }) => {
      const el = {
        tagName: tag.toUpperCase(),
        id: "",
        className: cls,
        disabled: false,
        type: "",
        getAttribute: (name: string) => (name === "src" ? "/missing.png" : null),
        contains: (other: unknown) => other === el,
        getBoundingClientRect: () => rect,
      };
      return el;
    };
    const brokenImg = {
      ...makeEl("img", "hero-img", { left: 0, top: 0, right: 200, bottom: 150, width: 200, height: 150 }),
      complete: true,
      naturalWidth: 0,
      loading: "eager",
      currentSrc: "/missing.png",
    };
    const wideBox = makeEl("div", "w-[500px] card", { left: 0, top: 200, right: 500, bottom: 300, width: 500, height: 100 });
    const blocker = makeEl("div", "fixed-overlay", { left: 10, top: 10, right: 120, bottom: 60, width: 110, height: 50 });
    const btn = makeEl("button", "buy-btn", { left: 10, top: 10, right: 120, bottom: 60, width: 110, height: 50 });

    (globalThis as Record<string, unknown>).window = {
      innerWidth: 390,
      innerHeight: 844,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflowX: "visible", pointerEvents: "auto" }),
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: { scrollWidth: 500, clientWidth: 390 },
      body: { querySelectorAll: () => [wideBox] },
      querySelectorAll: (sel: string) => (sel === "img" ? [brokenImg] : [btn]),
      elementFromPoint: () => blocker,
    };
    try {
      const issues = collectUiLayoutIssuesInPage("mobile 390x844");
      expect(issues.some((i) => i.kind === "broken-image" && i.detail.includes("/missing.png"))).toBe(true);
      expect(issues.some((i) => i.kind === "overflow" && i.detail.includes("scrollWidth=500px > clientWidth=390px") && i.detail.includes("<div.w-[500px].card>"))).toBe(true);
      expect(issues.some((i) => i.kind === "overlap" && i.detail.includes("<button.buy-btn>") && i.detail.includes("<div.fixed-overlay>"))).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });
});
