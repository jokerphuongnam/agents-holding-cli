// The standing instructions of one staff, loaded for EVERY run and every provider: company rules (conventions + recent
// decisions), the full persona, and the full text of the skills that match the task. staff_brief only ranks and
// summarises; the summary stays as the fallback when a full text cannot be read.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enrichBriefWithLocalSkills, enrichBriefWithPackSkills } from "./pack-skills.mjs";

export const MAX_SKILLS = 3;
const clip = (t, n) => { t = String(t ?? "").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const twice = async (f) => { try { return await f(); } catch { return await f(); } };

/** Server brief + rules + full persona/skills + pack and local skills. Throws when the brief or the company rules cannot
 * be read (briefOptional: only the rules are required): a staff must not start without its rules. A missing full persona/skill is reported through `warn`. */
export async function loadStaffBrief({ mcp, company, role, text, warn = () => {}, briefOptional = false }) {
  const [brief, rules, card] = await Promise.all([
    mcp("staff_brief", { company, role, text, max_skills: MAX_SKILLS }).catch((e) => { if (!briefOptional) throw e; warn(`staff_brief ${role} failed: ${e.message}`); return null; }),
    twice(() => mcp("history", { company, limit: 8 })),
    twice(() => mcp("get_role", { company, role })).catch((e) => { warn(`full persona of ${role} not loaded, using the summary: ${e.message}`); return null; }),
  ]);
  if (!rules || typeof rules !== "object") throw new Error("the company rules could not be read");
  const base = brief && typeof brief === "object" ? brief : { role, persona: null, skills: [] };
  const skills = await Promise.all((base.skills ?? []).map(async (s) => {
    try { const full = await twice(() => mcp("get_skill", { company, role, skill_id: s.id })); return full?.content ? { ...s, content: full.content } : s; }
    catch (e) { warn(`full skill ${s.id} not loaded, using the summary: ${e.message}`); return s; }
  }));
  const full = { ...base, role, skills, persona: card?.persona || base.persona, conventions: clip(rules.conventions, 20000) || null,
    decisions: (rules.decisions ?? []).map((d) => (typeof d === "string" ? d : d?.text)).filter(Boolean).map((d) => clip(d, 500)) };
  return enrichBriefWithLocalSkills(company, role, enrichBriefWithPackSkills(company, role, full));
}

/** What the repo itself says about the staff (.agents/company.json): description, responsibilities, manager, local skills. */
export function localStaffContext(role, staff, repo) {
  if (!staff || typeof staff !== "object") return null;
  const skills = Array.isArray(staff.skills) ? staff.skills.map((s) => (typeof s === "string" ? { provider: "local", name: s } : s)).filter(Boolean) : [];
  const body = skills.map((s) => {
    if ((s.provider ?? "local") !== "local" || !s.name) return null;
    for (const v of ["public", "private", "dependencies"]) {
      try { const p = join(repo, ".agents", "custom", "skills", v, s.name, "SKILL.md"); if (existsSync(p)) return `${s.name}: ${clip(readFileSync(p, "utf8"), 8000)}`; } catch {}
    }
    return `${s.name}: local skill file not found`;
  }).filter(Boolean);
  return [
    skills.length && `LOCAL STAFF SKILLS (${role}): ${skills.map((s) => `${s.provider ?? "local"}/${s.name ?? s.id ?? "skill"}`).join(", ")}`,
    body.length && `LOCAL SKILL CONTENT:\n${body.join("\n\n")}`,
    staff.description && `LOCAL STAFF DESCRIPTION (${role}): ${typeof staff.description === "string" ? staff.description : JSON.stringify(staff.description)}`,
    Array.isArray(staff.responsibilities) && staff.responsibilities.length && `LOCAL STAFF RESPONSIBILITIES (${role}): ${staff.responsibilities.join("; ")}`,
    staff.parent && `LOCAL STAFF MANAGER: ${staff.parent}`,
  ].filter(Boolean).join("\n\n") || null;
}
