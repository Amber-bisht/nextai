export const DRAFT_BUILDER_PROMPT_KEY = "nextai:draft_builder_prompt";

export interface DraftBuilderPayload {
  prompt: string;
  requirePlanApproval: boolean;
}

export interface BuilderTemplateItem {
  id: string;
  category: string;
  title: string;
  description: string;
  prompt: string;
  accent: string;
  surfaceTint: string;
  previewHeadline: string;
  previewMetric: string;
  previewPill: string;
}

export interface StarterCategoryTile {
  id: string;
  label: string;
  prompt: string;
}

export const STARTER_CATEGORY_TILES: StarterCategoryTile[] = [
  {
    id: "storefront",
    label: "Storefront",
    prompt:
      "Build an online storefront with curated product categories, search and filters, shopping cart, checkout flow, customer accounts, and a merchant dashboard to upload products and banners.",
  },
  {
    id: "saas",
    label: "SaaS App",
    prompt:
      "Build a team workspace and client billing app with project tracking, role-based access, team member invites, invoice history, and a live analytics overview.",
  },
  {
    id: "booking",
    label: "Booking",
    prompt:
      "Build a service booking and appointment platform where clients browse availability slots, book sessions, manage reservations, and staff confirm schedules from an admin calendar.",
  },
  {
    id: "portal",
    label: "Community",
    prompt:
      "Build a creator membership and course portal with gated lessons, member discussions, profile pages, bookmarking, and a creator publishing dashboard.",
  },
];

export const BUILDER_TEMPLATES: BuilderTemplateItem[] = [
  {
    id: "atelier-store",
    category: "E-Commerce",
    title: "Curated Brand Storefront",
    description:
      "Product catalog, category filters, cart drawer, checkout, order tracking, and merchant inventory editor.",
    prompt:
      "Create a curated brand storefront with featured collections, category filters, product detail pages, shopping cart, checkout, customer order history, and a merchant portal to add and edit products.",
    accent: "#FFC900",
    surfaceTint: "from-amber-500/20 via-orange-500/10 to-transparent",
    previewHeadline: "Autumn Essentials Drop",
    previewMetric: "$14.8k today",
    previewPill: "128 orders",
  },
  {
    id: "pulse-crm",
    category: "SaaS Workspace",
    title: "Client Portal & Billing",
    description:
      "Multi-client project tracker, deliverable approvals, shared files, team roles, and invoice management.",
    prompt:
      "Build a client portal and invoicing workspace where agencies manage active projects, share milestones, upload deliverables, invite team members, and send trackable invoices.",
    accent: "#38BDF8",
    surfaceTint: "from-sky-500/20 via-blue-500/10 to-transparent",
    previewHeadline: "Q4 Client Milestones",
    previewMetric: "94% on track",
    previewPill: "18 active clients",
  },
  {
    id: "calendra-studio",
    category: "Scheduling",
    title: "Booking & Session Studio",
    description:
      "Real-time availability calendar, instant client reservations, session reminders, and staff schedule view.",
    prompt:
      "Build an online booking platform for a consulting studio with service tiers, interactive time-slot selection, client booking dashboard, and an admin schedule manager.",
    accent: "#34D399",
    surfaceTint: "from-emerald-500/20 via-teal-500/10 to-transparent",
    previewHeadline: "Available Today · 6 Slots",
    previewMetric: "42 bookings",
    previewPill: "Confirmed",
  },
  {
    id: "cohort-hub",
    category: "Membership",
    title: "Creator Course & Hub",
    description:
      "Structured lesson modules, member profiles, discussion threads, saved lessons, and creator publishing.",
    prompt:
      "Build a creator membership and learning platform with structured video/text modules, progress tracking, member discussion threads, and a studio view to publish new lessons.",
    accent: "#FB7185",
    surfaceTint: "from-rose-500/20 via-pink-500/10 to-transparent",
    previewHeadline: "Design Systems Cohort",
    previewMetric: "84% completed",
    previewPill: "340 members",
  },
  {
    id: "ops-inventory",
    category: "Internal Tool",
    title: "Operations & Stock Desk",
    description:
      "Warehouse stock table, low-stock alerts, supplier orders, status workflows, and team activity audit.",
    prompt:
      "Build an internal operations and inventory management dashboard with searchable stock levels, supplier restock requests, low-inventory alerts, and role-based approval workflows.",
    accent: "#F59E0B",
    surfaceTint: "from-yellow-500/20 via-amber-500/10 to-transparent",
    previewHeadline: "Stock Health Overview",
    previewMetric: "4 low alerts",
    previewPill: "1,420 SKUs",
  },
  {
    id: "directory-board",
    category: "Marketplace",
    title: "Curated Talent Directory",
    description:
      "Searchable listings, specialty tags, saved shortlists, direct inquiry forms, and submission moderation.",
    prompt:
      "Build a curated directory and talent marketplace with filterable profiles, specialty tags, saved shortlists, direct inquiry messaging, and an admin moderation queue.",
    accent: "#60A5FA",
    surfaceTint: "from-blue-500/20 via-indigo-500/10 to-transparent",
    previewHeadline: "Verified Product Specialists",
    previewMetric: "86 listed",
    previewPill: "Open submissions",
  },
];

export function saveDraftBuilderPrompt(payload: DraftBuilderPayload): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(DRAFT_BUILDER_PROMPT_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or private-mode restriction
  }
}

export function consumeDraftBuilderPrompt(): DraftBuilderPayload | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(DRAFT_BUILDER_PROMPT_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(DRAFT_BUILDER_PROMPT_KEY);
    const parsed = JSON.parse(raw) as Partial<DraftBuilderPayload>;
    if (typeof parsed.prompt === "string" && parsed.prompt.trim()) {
      return {
        prompt: parsed.prompt,
        requirePlanApproval: parsed.requirePlanApproval !== false,
      };
    }
    return null;
  } catch {
    return null;
  }
}
