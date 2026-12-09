
const express = require("express");
const { randomUUID } = require("node:crypto");
const { requireAuth } = require("../middleware/require-auth");

function createGroupsRouter(db) {
  const router = express.Router();

  // Require login for every group endpoint.
  router.use(requireAuth(db));

  // Reusable database queries.
  const findGroup = db.prepare(`
    SELECT id, name, created_by, created_at
    FROM chat_groups
    WHERE id = ?
  `);

  const findUser = db.prepare(`
    SELECT id, username
    FROM users
    WHERE id = ?
  `);

  const isMember = db.prepare(`
    SELECT 1
    FROM group_members
    WHERE group_id = ? AND user_id = ?
  `);

  // 1. CREATE A GROUP
  router.post("/", (req, res) => {
    const name =
      typeof req.body?.name === "string"
        ? req.body.name.trim()
        : "";

    if (!name || name.length > 80) {
      return res.status(400).json({
        error: {
          code: "INVALID_GROUP_NAME",
          message: "Group name must contain between 1 and 80 characters."
        }
      });
    }

    const group = {
      id: randomUUID(),
      name,
      createdBy: req.user.id,
      createdAt: Date.now()
    };

    const createGroup = db.transaction(() => {
      db.prepare(`
        INSERT INTO chat_groups (id, name, created_by, created_at)
        VALUES (?, ?, ?, ?)
      `).run(
        group.id,
        group.name,
        group.createdBy,
        group.createdAt
      );

      // The creator automatically becomes the first member.
      db.prepare(`
        INSERT INTO group_members (group_id, user_id, joined_at)
        VALUES (?, ?, ?)
      `).run(
        group.id,
        req.user.id,
        group.createdAt
      );
    });

    createGroup();

    return res.status(201).json({
      group: {
        id: group.id,
        name: group.name,
        createdBy: group.createdBy,
        createdAt: group.createdAt
      }
    });
  });

  // 2. GET MY GROUPS
  router.get("/", (req, res) => {
    const groups = db.prepare(`
      SELECT
        g.id,
        g.name,
        g.created_by AS createdBy,
        g.created_at AS createdAt,
        COUNT(gm.user_id) AS memberCount
      FROM chat_groups AS g
      JOIN group_members AS gm ON gm.group_id = g.id
      WHERE g.id IN (
        SELECT group_id
        FROM group_members
        WHERE user_id = ?
      )
      GROUP BY g.id
      ORDER BY g.created_at DESC
    `).all(req.user.id);

    return res.json({ groups });
  });

  // 3. ADD A MEMBER (ONLY THE GROUP CREATOR)
  router.post("/:id/members", (req, res) => {
    const group = findGroup.get(req.params.id);

    if (!group) {
      return res.status(404).json({
        error: {
          code: "GROUP_NOT_FOUND",
          message: "Group does not exist."
        }
      });
    }

    if (group.created_by !== req.user.id) {
      return res.status(403).json({
        error: {
          code: "NOT_GROUP_CREATOR",
          message: "Only the group creator can add members."
        }
      });
    }

    const userId = req.body?.userId;

    if (typeof userId !== "string" || !userId.trim()) {
      return res.status(400).json({
        error: {
          code: "INVALID_USER_ID",
          message: "A valid userId is required."
        }
      });
    }

    const user = findUser.get(userId.trim());

    if (!user) {
      return res.status(404).json({
        error: {
          code: "USER_NOT_FOUND",
          message: "User does not exist."
        }
      });
    }

    if (isMember.get(group.id, user.id)) {
      return res.status(409).json({
        error: {
          code: "ALREADY_GROUP_MEMBER",
          message: "This user is already a group member."
        }
      });
    }

    db.prepare(`
      INSERT INTO group_members (group_id, user_id, joined_at)
      VALUES (?, ?, ?)
    `).run(group.id, user.id, Date.now());

    return res.status(201).json({
      message: "Member added successfully.",
      member: {
        id: user.id,
        username: user.username
      }
    });
  });

  // 4. GET GROUP MEMBERS
  router.get("/:id/members", (req, res) => {
    const group = findGroup.get(req.params.id);

    if (!group) {
      return res.status(404).json({
        error: {
          code: "GROUP_NOT_FOUND",
          message: "Group does not exist."
        }
      });
    }

    if (!isMember.get(group.id, req.user.id)) {
      return res.status(403).json({
        error: {
          code: "NOT_GROUP_MEMBER",
          message: "You must be a group member to view its members."
        }
      });
    }

    const members = db.prepare(`
      SELECT users.id, users.username, group_members.joined_at AS joinedAt
      FROM group_members
      JOIN users ON users.id = group_members.user_id
      WHERE group_members.group_id = ?
      ORDER BY group_members.joined_at ASC
    `).all(group.id);

    return res.json({ members });
  });

  // 5. LEAVE A GROUP
  router.delete("/:id/members/me", (req, res) => {
    const group = findGroup.get(req.params.id);

    if (!group) {
      return res.status(404).json({
        error: {
          code: "GROUP_NOT_FOUND",
          message: "Group does not exist."
        }
      });
    }

    if (!isMember.get(group.id, req.user.id)) {
      return res.status(404).json({
        error: {
          code: "NOT_GROUP_MEMBER",
          message: "You are not a member of this group."
        }
      });
    }

    const leaveGroup = db.transaction(() => {
      // If the creator leaves, transfer ownership to the
      // member who joined earliest.
      if (group.created_by === req.user.id) {
        const nextCreator = db.prepare(`
          SELECT user_id
          FROM group_members
          WHERE group_id = ? AND user_id != ?
          ORDER BY joined_at ASC, user_id ASC
          LIMIT 1
        `).get(group.id, req.user.id);

        if (!nextCreator) {
          return false;
        }

        db.prepare(`
          UPDATE chat_groups
          SET created_by = ?
          WHERE id = ?
        `).run(nextCreator.user_id, group.id);
      }

      db.prepare(`
        DELETE FROM group_members
        WHERE group_id = ? AND user_id = ?
      `).run(group.id, req.user.id);

      return true;
    });

    const success = leaveGroup();

    if (!success) {
      return res.status(409).json({
        error: {
          code: "LAST_GROUP_MEMBER",
          message: "The only group member cannot leave. Add another member first."
        }
      });
    }

    return res.status(204).send();
  });

  return router;
}

module.exports = { createGroupsRouter };
