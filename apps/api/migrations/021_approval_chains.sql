-- Approval chains (approvers answer one step at a time), in-app inbox support, and reminder/escalation bookkeeping.
ALTER TABLE approvals ADD COLUMN approval_order TEXT NOT NULL DEFAULT 'parallel' CHECK (approval_order IN ('parallel', 'sequence'));
ALTER TABLE approvals ADD COLUMN escalated_at TIMESTAMPTZ;

-- step: 0 for everyone in a parallel request; 0, 1, 2 ... in a sequence. notified_at is when the person was last mailed the link.
ALTER TABLE approval_approvers ADD COLUMN step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approval_approvers ADD COLUMN notified_at TIMESTAMPTZ;
ALTER TABLE approval_approvers ADD COLUMN reminded_at TIMESTAMPTZ;
ALTER TABLE approval_approvers ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0;
