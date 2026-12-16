export const STOP_CONTINUATION_TEMPLATE = `Only an explicit user /stop-continuation persists a hard stop.
It blocks idle continuation, including the todo-continuation-enforcer, for this session.
If called as a skill, this only pauses continuation and preserves the goal, plan, and background tasks.
Say "continue" to release a temporary pause. Use /resume-continuation to release a hard stop.`
