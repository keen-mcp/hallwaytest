import type { D1DatabaseLike } from "./task-store";

export type DefaultDispatchAssignment = {
  projectId: string;
  testerId: string;
};

export async function resolveDefaultDispatchAssignment(
  db: D1DatabaseLike,
  ownerKey: string,
  qaSeedId: string,
): Promise<DefaultDispatchAssignment> {
  const timestamp = new Date().toISOString();
  const projectId = `mcp-default-${ownerKey}`;

  await db.prepare(`-- owner-default-project:ensure-owner
    INSERT INTO users (id, email, name, role, created_at, updated_at)
    VALUES (?, ?, 'MCP Owner', 'owner', ?, ?)
    ON CONFLICT(id) DO NOTHING`)
    .bind(ownerKey, `owner-${ownerKey}@mcp.local`, timestamp, timestamp)
    .run();
  await db.prepare(`-- owner-default-project:ensure-qa
    INSERT INTO users (id, email, name, role, created_at, updated_at)
    VALUES (?, ?, 'Seeded QA', 'qa', ?, ?)
    ON CONFLICT(id) DO NOTHING`)
    .bind(qaSeedId, `qa-${qaSeedId}@mcp.local`, timestamp, timestamp)
    .run();
  await db.prepare(`-- owner-default-project:ensure-project
    INSERT INTO projects (id, owner_user_id, name, is_default, created_at, updated_at)
    VALUES (?, ?, 'Default project', 1, ?, ?)
    ON CONFLICT DO NOTHING`)
    .bind(projectId, ownerKey, timestamp, timestamp)
    .run();
  await db.prepare(`-- owner-default-project:ensure-assignment
    INSERT INTO project_qa_assignments (project_id, tester_id, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT(project_id, tester_id) DO NOTHING`)
    .bind(projectId, qaSeedId, timestamp)
    .run();

  const assignment = await db.prepare(`-- owner-default-project:resolve
    SELECT project.id AS project_id, assignment.tester_id
    FROM projects AS project
    JOIN project_qa_assignments AS assignment ON assignment.project_id = project.id
    WHERE project.id = ? AND project.owner_user_id = ? AND project.is_default = 1 AND assignment.tester_id = ?`)
    .bind(projectId, ownerKey, qaSeedId)
    .first<{ project_id: string; tester_id: string }>();
  if (!assignment) throw new Error("Default dispatch assignment is unavailable.");

  return { projectId: assignment.project_id, testerId: assignment.tester_id };
}
