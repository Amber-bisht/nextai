/**
 * Pure iptables rule builders for Firecracker TAP devices (S2).
 *
 * Each TAP gets two dedicated chains: `<prefix>-out` for traffic leaving the guest
 * (FORWARD -i tap) and `<prefix>-in` for traffic towards the guest (FORWARD -o tap).
 * Setup creates the chains and two jump rules; teardown removes exactly those.
 */

export const BLOCKED_GUEST_DESTINATIONS = [
  "169.254.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
] as const;

export const ALLOWED_EGRESS_TCP_PORTS = [53, 80, 443, 5432, 6543] as const;
export const ALLOWED_EGRESS_UDP_PORTS = [53] as const;

export const TAP_NAME_RE = /^fc-tap-\d{1,3}$/;
export const TAP_CHAIN_RE = /^NA-(fc-tap-\d{1,3})-(?:in|out)$/;

export interface TapFirewallRules {
  outChain: string;
  inChain: string;
  /** Commands in order; each is a full argv starting with "iptables". */
  setup: string[][];
  /** Exact inverse of `setup`, in a safe order. */
  teardown: string[][];
}

export function tapChainNames(tapName: string): { outChain: string; inChain: string } {
  return { outChain: `NA-${tapName}-out`, inChain: `NA-${tapName}-in` };
}

export function buildTapFirewallRules(tapName: string, guestIp: string): TapFirewallRules {
  if (!TAP_NAME_RE.test(tapName)) throw new Error(`Invalid TAP name: ${tapName}`);
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(guestIp)) throw new Error(`Invalid guest IP: ${guestIp}`);
  const { outChain, inChain } = tapChainNames(tapName);
  const ipt = (...args: string[]) => ["iptables", ...args];

  const setup: string[][] = [
    ipt("-N", outChain),
    ipt("-A", outChain, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"),
    // Anti-spoofing: the guest may only send from its own address.
    ipt("-A", outChain, "!", "-s", guestIp, "-j", "DROP"),
    ...BLOCKED_GUEST_DESTINATIONS.map((cidr) => ipt("-A", outChain, "-d", cidr, "-j", "DROP")),
    ...ALLOWED_EGRESS_UDP_PORTS.map((port) =>
      ipt("-A", outChain, "-p", "udp", "--dport", String(port), "-j", "ACCEPT"),
    ),
    ...ALLOWED_EGRESS_TCP_PORTS.map((port) =>
      ipt("-A", outChain, "-p", "tcp", "--dport", String(port), "-j", "ACCEPT"),
    ),
    ipt("-A", outChain, "-j", "DROP"),

    ipt("-N", inChain),
    ipt("-A", inChain, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"),
    ipt("-A", inChain, "-j", "DROP"),

    ipt("-I", "FORWARD", "1", "-i", tapName, "-j", outChain),
    ipt("-I", "FORWARD", "1", "-o", tapName, "-j", inChain),
  ];

  const teardown: string[][] = [
    ipt("-D", "FORWARD", "-i", tapName, "-j", outChain),
    ipt("-D", "FORWARD", "-o", tapName, "-j", inChain),
    ipt("-F", outChain),
    ipt("-X", outChain),
    ipt("-F", inChain),
    ipt("-X", inChain),
  ];

  return { outChain, inChain, setup, teardown };
}

/**
 * Host protection: guests never open connections to the host itself (the agent
 * calls the guest, never the reverse). Rule specs without the -I/-A/-C/-D verb,
 * in the order they must appear in INPUT (accept established first).
 */
export function buildHostProtectionRuleSpecs(): string[][] {
  return [
    ["-i", "fc-tap+", "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"],
    ["-i", "fc-tap+", "-j", "DROP"],
  ];
}

/**
 * Fallback FORWARD rules appended after every per-TAP jump: any guest traffic that is
 * not handled by its TAP chain (e.g. a TAP created outside the agent) is dropped.
 */
export function buildForwardFallbackRuleSpecs(): string[][] {
  return [
    ["-i", "fc-tap+", "-j", "DROP"],
    ["-o", "fc-tap+", "-j", "DROP"],
  ];
}
