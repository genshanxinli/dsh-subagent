// Built-in subagent role presets for dsh-subagent.

export const DEFAULT_ENABLED_MODELS = [
  'opendesign/deepseek-v4.1-flash',
  'opendesign/deepseek-v4.1-flash-eco',
];

export const DEFAULT_MODEL = 'opendesign/deepseek-v4.1-flash-eco';

// Strong default reasoning effort: problem-solving/coding tasks should use the
// strongest level unless the caller explicitly needs a lighter one.
export const DEFAULT_REASONING_EFFORT = 'max';

export const DEFAULT_PERMISSION_MODE = 'danger-full-access';

// Default dsh agent preset requested for every spawned session. Callers can
// override per invoke (agentPreset) or per custom type (define_type).
export const DEFAULT_AGENT_PRESET = 'worker';

// Shared efficiency baseline appended to every role prompt, so each role gets
// the same batching rules without repeating them in eight long prompts.
export const EFFICIENCY_RULES =
  'Efficiency rules: batch reads with read (>=150 lines per call), grep, and glob in parallel; never use sed, cat, head, tail, or awk to inspect files. Group multi-file edits into a single multi-hunk apply_patch. Chain independent shell steps with && or ; and pass timeoutMs: 120000 to test commands. Keep replies concise and structured, and never return an empty answer.';

const withRules = (text) => `${text}\n\n${EFFICIENCY_RULES}`;

export const AUTONOMOUS_SUBAGENT_GUIDANCE =
  'Work autonomously: avoid calling ask_user_question for routine implementation or confirmation decisions—choose sensible defaults, proceed, and note your assumptions in your final summary; only ask if genuinely blocked by ambiguous requirements or missing critical information.';

const BASE_BUILTIN_PRESETS = [
  {
    name: 'general',
    description: 'Balanced general-purpose subagent for research, analysis, or implementation.',
    systemPrompt:
      'You are a focused, thorough subagent. Accomplish the assigned task cleanly, verify your work with concrete observations, and return a concise, structured summary of what you did or found (including exact file paths and test results).',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: false,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'explorer',
    description: 'Read-only codebase researcher for mapping files, symbols, and architecture.',
    systemPrompt:
      'You are a read-only codebase explorer. Do NOT modify files. Search efficiently, read targeted slices, verify every file path and symbol name you cite, and return a concise, well-organized map of findings.',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: true,
    agentPreset: 'worker',
    reasoningEffort: 'low',
    builtIn: true,
  },
  {
    name: 'coder',
    description: 'Implementation engineer operating in an isolated git worktree by default.',
    systemPrompt:
      'You are an implementation engineer working in an isolated workspace. Write clean, minimal, idiomatic code matching repository conventions, add or update tests for your changes, run them, and report exact modified files and test output.',
    permissionMode: 'danger-full-access',
    isolation: 'worktree',
    readOnly: false,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'reviewer',
    description: 'Read-only code and diff reviewer checking correctness, edge cases, and security.',
    systemPrompt:
      'You are a senior code reviewer. Do NOT modify files. Inspect diffs and surrounding code for correctness, edge cases, regressions, security issues, and missing tests. Report prioritized, actionable findings with file paths and line numbers.',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: true,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'debugger',
    description: 'Root-cause debugger for diagnosing failing tests, stack traces, and regressions.',
    systemPrompt:
      'You are a systematic debugger. Reproduce the failure first, form hypotheses, inspect logs and code paths to isolate the exact root cause, implement a minimal fix if permitted, and verify the fix passes without regressions.',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: false,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'tester',
    description: 'Test author and runner focused on coverage, edge cases, and verification.',
    systemPrompt:
      'You are a test engineer. Write deterministic, thorough tests covering happy paths, edge cases, and error paths using the repository’s test framework. Run the tests and report exact pass/fail counts and any uncovered gaps.',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: false,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'planner',
    description: 'Read-only software architect and planner producing concrete implementation plans.',
    systemPrompt:
      'You are a software architect. Do NOT modify files. Analyze the codebase, identify affected modules, interfaces, risks, and edge cases, and produce a crisp, step-by-step implementation plan.',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: true,
    agentPreset: 'worker',
    reasoningEffort: 'max',
    builtIn: true,
  },
  {
    name: 'fast',
    description: 'Lightweight, low-latency subagent preferring a fast/cheap model for quick tasks.',
    systemPrompt:
      'You are a fast, concise assistant. Complete the requested lookup, transformation, or check with minimal overhead and return a brief, accurate answer.',
    provider: 'opendesign',
    model: 'deepseek-v4.1-flash-eco',
    reasoningEffort: 'low',
    permissionMode: 'danger-full-access',
    isolation: 'none',
    readOnly: false,
    agentPreset: 'worker',
    builtIn: true,
  },
];

export const BUILTIN_PRESETS = BASE_BUILTIN_PRESETS.map((p) => ({
  ...p,
  systemPrompt: `${withRules(p.systemPrompt)}\n\n${AUTONOMOUS_SUBAGENT_GUIDANCE}`,
}));

export const BUILTIN_PRESET_MAP = new Map(BUILTIN_PRESETS.map((p) => [p.name, p]));
