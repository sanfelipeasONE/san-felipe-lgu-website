import {
  LayoutDashboard,
  Newspaper,
  FileText,
  Users2,
  Users,
  ShieldCheck,
  History,
  Layers,
  Palmtree,
  FileSpreadsheet,
  HeartHandshake,
  ScrollText,
  type LucideIcon,
} from "lucide-react";
import { hasPermission, isSystemScoped } from "@/lib/authz/scope";

export type NavSectionKey = "main" | "content" | "transparency" | "administration" | "system";

export interface AdminNavChildItem {
  id: string;
  label: string;
  href: string;
  description?: string;
  requiredPermission?: string;
  requiredAnyPermission?: string[];
  requiredScope?: "system" | "office";
}

export interface AdminNavItem {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
  section: NavSectionKey;
  description: string;
  requiredPermission?: string;
  requiredAnyPermission?: string[];
  requiredScope?: "system" | "office";
  allowSystemScope?: boolean;
  excludeRoleSlugs?: string[];
  isImplemented: boolean;
  phaseLabel?: string;
  children?: AdminNavChildItem[];
}

export interface AdminNavSection {
  key: NavSectionKey;
  title: string;
  items: AdminNavItem[];
}

export const ADMIN_NAV_CONFIG: AdminNavSection[] = [
  {
    key: "main",
    title: "Main",
    items: [
      {
        id: "dashboard",
        label: "Dashboard",
        href: "/admin",
        icon: LayoutDashboard,
        section: "main",
        description: "Municipal workspace overview and system status",
        isImplemented: true,
      },
    ],
  },
  {
    key: "content",
    title: "Content Management",
    items: [
      {
        id: "news",
        label: "News & Advisories",
        href: "/admin/news",
        icon: Newspaper,
        section: "content",
        description: "Press releases, public advisories, and municipal news",
        requiredPermission: "posts.view",
        isImplemented: true,
      },
      {
        id: "services",
        label: "Municipal Services",
        href: "/admin/services",
        icon: Layers,
        section: "content",
        description: "Official municipal frontline service guidelines and content",
        requiredPermission: "services.view",
        isImplemented: true,
        children: [
          {
            id: "services-citizens-charter",
            label: "Citizen's Charter",
            href: "/admin/services/citizens-charter/edit",
            requiredPermission: "services.view",
          },
          {
            id: "services-business-permits",
            label: "Business Permits",
            href: "/admin/services/business-permits/edit",
            requiredPermission: "services.view",
          },
        ],
      },
      {
        id: "documents",
        label: "Documents",
        href: "/admin/documents",
        icon: FileText,
        section: "content",
        description: "Official municipal forms, guidelines, and public documents",
        requiredPermission: "documents.view",
        isImplemented: true,
      },
      {
        id: "job-opportunities",
        label: "Job Opportunities",
        href: "/admin/jobs",
        icon: Users2,
        section: "content",
        description: "LGU career vacancies and application guidelines",
        requiredPermission: "jobs.view",
        allowSystemScope: true,
        isImplemented: true,
      },
      {
        id: "tourism",
        label: "Tourism",
        href: "/admin/tourism",
        icon: Palmtree,
        section: "content",
        description: "Municipal tourism attractions, resorts, culture, and local products",
        requiredPermission: "tourism.view",
        isImplemented: true,
      },
      {
        id: "gad-corner",
        label: "GAD Corner",
        href: "/admin/gad",
        icon: HeartHandshake,
        section: "content",
        description: "Gender and Development news, publications, and official resources",
        requiredAnyPermission: ["posts.view", "documents.view"],
        excludeRoleSlugs: ["tourism-content-manager"],
        isImplemented: true,
      },
    ],
  },
  {
    key: "transparency",
    title: "Transparency",
    items: [
      {
        id: "transparency-procurement",
        label: "Procurement",
        href: "/admin/transparency/procurement",
        icon: FileSpreadsheet,
        section: "transparency",
        description: "Official public procurement notices, bidding opportunities, and disclosure records",
        requiredPermission: "documents.view",
        isImplemented: true,
      },
      {
        id: "transparency-soma",
        label: "State of the Municipal Address (SOMA)",
        href: "/admin/transparency/soma",
        icon: ScrollText,
        section: "transparency",
        description: "Official State of the Municipal Address (SOMA) reports and executive transparency publications",
        requiredPermission: "documents.view",
        isImplemented: true,
      },
      {
        id: "transparency-sb-resolutions",
        label: "SB Resolutions and Ordinances",
        href: "/admin/transparency/sangguniang-bayan-resolutions",
        icon: FileText,
        section: "transparency",
        description: "Official Sangguniang Bayan resolutions and ordinances, adoption metadata, and public PDF issuances",
        requiredPermission: "sb_resolutions.view",
        allowSystemScope: true,
        isImplemented: true,
      },
    ],
  },
  {
    key: "administration",
    title: "Administration",
    items: [
      {
        id: "users",
        label: "Accounts",
        href: "/admin/users",
        icon: Users,
        section: "administration",
        description: "Municipal administrator accounts and operational identity",
        requiredPermission: "users.view",
        // Available to Super Admin (all offices) AND Office Admin (own office)
        isImplemented: true,
      },
      {
        id: "roles",
        label: "Roles & Permissions",
        href: "/admin/roles",
        icon: ShieldCheck,
        section: "administration",
        description: "System role definitions and granular authority assignments",
        requiredPermission: "settings.manage",
        requiredScope: "system",
        isImplemented: true,
      },
    ],
  },
  {
    key: "system",
    title: "System",
    items: [
      {
        id: "audit-logs",
        label: "Audit Logs",
        href: "/admin/audit-logs",
        icon: History,
        section: "system",
        description: "Immutable security, authentication, and content audit trail",
        requiredPermission: "audit.view",
        requiredScope: "system",
        isImplemented: true,
      },
    ],
  },
];

/**
 * Filters the master navigation tree against the user's server-resolved
 * permissions and operational scope.
 *
 * Rules:
 * - If requiredPermission is present, user MUST hold that permission code.
 * - If requiredScope is "system", user MUST have isSystemScope === true.
 * - If requiredScope is "office", user MUST have isSystemScope === false.
 * - Empty sections are stripped.
 */
export function getVisibleNavSections(user: {
  permissions: string[];
  isSystemScope: boolean;
  role?: { slug?: string } | null;
}): AdminNavSection[] {
  return ADMIN_NAV_CONFIG.map((section) => {
    const visibleItems = section.items
      .filter((item) => {
        // 0. Exclude explicitly disallowed role slugs (e.g. Tourism Content Manager excluded from GAD Corner)
        if (
          item.excludeRoleSlugs &&
          user.role?.slug &&
          item.excludeRoleSlugs.includes(user.role.slug)
        ) {
          return false;
        }

        // 0b. System-scoped Super Admin bypass for explicitly opted-in modules
        if (item.allowSystemScope && isSystemScoped(user)) {
          return true;
        }

        // 1. Check required permission
        if (item.requiredPermission && !hasPermission(user, item.requiredPermission)) {
          return false;
        }

        // 1b. Check required any permission (OR condition)
        if (item.requiredAnyPermission && item.requiredAnyPermission.length > 0) {
          const hasAny = item.requiredAnyPermission.some((perm) => hasPermission(user, perm));
          if (!hasAny) {
            return false;
          }
        }

        // 2. Check required scope
        if (item.requiredScope === "system" && !isSystemScoped(user)) {
          return false;
        }
        if (item.requiredScope === "office" && isSystemScoped(user)) {
          return false;
        }

        return true;
      })
      .map((item) => {
        if (!item.children || item.children.length === 0) {
          return item;
        }
        const visibleChildren = item.children.filter((child) => {
          if (child.requiredPermission && !hasPermission(user, child.requiredPermission)) {
            return false;
          }
          if (child.requiredAnyPermission && child.requiredAnyPermission.length > 0) {
            const hasAny = child.requiredAnyPermission.some((perm) => hasPermission(user, perm));
            if (!hasAny) {
              return false;
            }
          }
          if (child.requiredScope === "system" && !isSystemScoped(user)) {
            return false;
          }
          if (child.requiredScope === "office" && isSystemScoped(user)) {
            return false;
          }
          return true;
        });
        return {
          ...item,
          children: visibleChildren,
        };
      });

    return {
      ...section,
      items: visibleItems,
    };
  }).filter((section) => section.items.length > 0);
}
