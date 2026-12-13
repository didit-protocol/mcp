// Public build: the Didit skills (generated from didit-protocol/skills into src/skills-content.ts)
// name tool families the open-source distribution does not have, so this module is empty. With no
// skills, the server does not announce the skills extension (skills.ts).

export interface SkillSource {
  plugin: string;
  name: string;
  frontmatter: Record<string, string>;
  files: Record<string, string>;
}

export const SKILLS_SOURCE = { repository: "didit-protocol/skills", commit: "" };

export const SKILL_SOURCES: SkillSource[] = [];
