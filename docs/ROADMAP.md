# Future state

Ideas agreed as direction but not scheduled or designed.

## AI assistant in GridWorks

**Goals**

1. An AI assistant inside GridWorks that helps users.
2. The same assistant can take bug reports and feature requests and address them in this codebase.
3. No dedicated product owner; human oversight of bug fixes and feature changes is reduced to approve / disapprove.

**Proposed approach (to be validated)**

- In the app: an assistant built on the GitHub Copilot SDK (preferred, since the codebase is on GitHub) or a model hosted in our Azure tenant. Decide after comparing data handling, licensing for users without Copilot, and cost.
- It acts with the signed-in user's permissions only.
- Requests become GitHub issues. The Copilot coding agent opens a pull request with tests; CI runs; a person approves or rejects; the approved change is deployed.

**Guardrails**

- A person approves every merge and deployment. Branch protection enforces this.
- Text from users is untrusted input: it must not be able to grant permissions, reach secrets, or change the pipeline.
- The repository is public today, so issues and pull requests must never contain client data. Make it private before connecting the assistant.
- Changes to authentication, permissions, database migrations and infrastructure get a closer review than approve / disapprove.

**Open questions**

- Who approves, and who covers for them?
- Who decides between conflicting or low-value requests?
- How is a bad release rolled back, especially after a database migration?
