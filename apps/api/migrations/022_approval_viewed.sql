-- When each approver first opened the request. Answering is refused until they have, so no approval is given blind.
ALTER TABLE approval_approvers ADD COLUMN viewed_at TIMESTAMPTZ;
