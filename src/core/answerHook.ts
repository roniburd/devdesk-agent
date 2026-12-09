import { versionAtLeast, WEB_ACCESS } from './edition';
import { shellQuote } from './shell';

/**
 * The answer hook: a second DevDesk hook script, `devdesk_answer.py`, that Claude Code runs on PermissionRequest next to
 * the status hook (`devdesk_hook.py`). Claude Code shows its own dialog while the hook runs, and whichever answers first
 * wins, so the terminal stays usable throughout. The hook waits only while web access runs with
 * `devdesk.web.hookAnswers` on: it publishes a request in `<stateDir>/answers/<session>/`, waits for the daemon's claim
 * on it (see `answerFiles.ts`), checks the claim's small decision record against the tool call it holds in memory, and
 * prints Claude Code's decision. The tool input never goes to disk.
 */

export const ANSWER_SCRIPT_NAME = 'devdesk_answer.py';

/**
 * The answer script's version, in its second line (`# devdesk-answer-version: N`). As with the status hook's script,
 * a window writes it only when the installed one is not newer (`replacesAnswerScript`), and v2 counts in the 200s.
 * Bump it with every change to the script.
 */
export const ANSWER_SCRIPT_VERSION = 201;

/**
 * The `timeout` of the answer hook's settings.json entry, in seconds: Claude Code ends the hook after this long. A
 * prompt left open longer is answered in the terminal or by keys. A constant, as changing it means rewriting
 * settings.json.
 */
export const ANSWER_HOOK_TIMEOUT_S = 1800;

/**
 * The first Claude Code version that takes each kind of answer from the hook; `null`: the kind always goes by keys.
 * 2.1.339 is the version the live probes checked. The script gets this table as JSON and refuses a decision whose kind
 * the session's Claude Code (from its transcript) does not take.
 *
 * The probes on 2.1.339 also showed that a decision printed after the prompt was answered in the terminal is ignored:
 * neither the next prompt nor the session mode changes. Claude Code ends the hook when the terminal answer is No or
 * Esc, and leaves it running after Yes, a typed answer or plan feedback.
 */
export const HOOK_ANSWER_SINCE = {
  'permission.allow': '2.1.339',
  'permission.deny': '2.1.339',
  'permission.mode': '2.1.339',
  // Only an exact echo of one received permission suggestion.
  'permission.rule': '2.1.339',
  // Single- and multi-select labels (the docs say multi-select answers join the labels with ", ").
  'question.choice': '2.1.339',
  // A typed answer: the text as the question's value in `answers`. Claude Code records it as it records an answer typed
  // after "Type something else" in the terminal.
  'question.text': '2.1.339',
  'plan.approve': '2.1.339',
  // Plan feedback: deny on ExitPlanMode with the feedback as the message. Claude Code stays in plan mode and Claude
  // revises the plan. The message becomes the tool result as it is, so end it the way the terminal's "Tell Claude what
  // to change" does ("... the user said:\n<feedback>"), which answerText reads as `Plan not approved: <feedback>`.
  'plan.feedback': '2.1.339',
} as const;

export type HookAnswerKind = keyof typeof HOOK_ANSWER_SINCE;

/** The lowest non-null floor in HOOK_ANSWER_SINCE: an older Claude Code gets no answer hook at all. */
export const ANSWER_HOOK_MIN: string = (Object.values(HOOK_ANSWER_SINCE).filter((v): v is NonNullable<typeof v> => v !== null) as string[]).reduce((a, b) =>
  versionAtLeast(a, b) ? b : a,
);

/** Whether Claude Code `version` (`claude --version`; undefined when unknown) gets the answer hook. */
export const answerHookApplies = (version: string | undefined): boolean => version !== undefined && versionAtLeast(version, ANSWER_HOOK_MIN);

/**
 * The command Claude Code runs (via `sh -c`) for the answer hook. It keeps the script's stdout, which carries the
 * decision, drops its stderr, and always exits 0, even when the script is missing.
 */
export function answerHookCommand(scriptPath: string, stateDir: string): string {
  const script = shellQuote(scriptPath);
  return `[ -f ${script} ] && DEVDESK_STATE_DIR=${shellQuote(stateDir)} python3 -I ${script} 2>/dev/null; exit 0`;
}

const ANSWER_VERSION_LINE = /^# devdesk-answer-version: (\d+)$/m;

/** The version an installed answer script says it is; 0 when it says none. */
export function answerScriptVersion(script: string): number {
  const m = ANSWER_VERSION_LINE.exec(script);
  return m ? Number.parseInt(m[1], 10) : 0;
}

/** Whether to write `ours` over the installed answer script (undefined: none installed): it differs and is not newer. */
export function replacesAnswerScript(installed: string | undefined, ours = ANSWER_SCRIPT): boolean {
  if (installed === undefined) return true;
  return installed !== ours && answerScriptVersion(installed) <= answerScriptVersion(ours);
}

/**
 * Python 3.9, standard library only. Prints a PermissionRequest decision when web access answered first, else nothing;
 * always exits 0. The test-only variables DEVDESK_ANSWER_DEADLINE_S, DEVDESK_ANSWER_POLL_MS, DEVDESK_ANSWER_GRACE_S
 * and DEVDESK_TEST_CLAUDE_PID shorten its waits and name the Claude process.
 */
export const ANSWER_SCRIPT = String.raw`#!/usr/bin/env python3
# devdesk-answer-version: ${ANSWER_SCRIPT_VERSION}
"""
DevDesk Agents: lets DevDesk web access answer a Claude Code permission prompt, question or plan approval.

Claude Code runs this on PermissionRequest and shows its own dialog meanwhile; whichever answers first wins. It waits
only while web access runs with answer hooks on, and prints a decision only for a claim web access made on its request
that it checked against the tool call. In every other case it exits without printing, and the dialog decides.
"""
import json
import os
import re
import signal
import stat
import sys
import time

STATE_DIR = os.environ.get('DEVDESK_STATE_DIR') or os.path.expanduser('~/.claude/devdesk/state')
WEB_STATE = os.path.join(STATE_DIR, '${WEB_ACCESS.dirName}', 'web.json')
ANSWERS_DIR = os.path.join(STATE_DIR, 'answers')
SHELLS = ('sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'tcsh')
# The first Claude Code version that takes each kind of answer from this hook; None: that kind never goes through it.
SINCE = json.loads('${JSON.stringify(HOOK_ANSWER_SINCE)}')
MIN_VERSION = '${ANSWER_HOOK_MIN}'


def env_seconds(name, default, scale=1.0):
    """A positive number from a test-only environment variable, times scale; else default."""
    try:
        value = float(os.environ.get(name, '')) * scale
    except ValueError:
        return default
    return value if value > 0 else default


# Claude Code ends the hook after its settings.json timeout (1800 s): the waiter gives up 30 s before that.
DEADLINE_S = env_seconds('DEVDESK_ANSWER_DEADLINE_S', 1800 - 30)
# How often it looks for web access's claim: every 100 ms for the first 3 s (an answer usually comes while the page
# shows the prompt already), then every 250 ms.
FAST_POLL_S = env_seconds('DEVDESK_ANSWER_POLL_MS', 0.1, 0.001)
SLOW_POLL_S = env_seconds('DEVDESK_ANSWER_POLL_MS', 0.25, 0.001)
FAST_FOR_S = 3
# How often it checks that the prompt is still open (Claude, web access, the session record), and reads the transcript.
CHECK_EVERY_S = 1
TAIL_EVERY_S = 2
# How long web access may be gone before the waiter gives up: a daemon restart (a setting change) takes a few seconds.
GRACE_S = env_seconds('DEVDESK_ANSWER_GRACE_S', 60)
# How much of the transcript's end it reads.
TAIL_BYTES = 65536
# At most this many waiting requests per session (several agents asking at once); more exit at once.
MAX_REQUESTS = 8
# Sizes the request and the decision are held to.
DETAIL_CHARS = 200
MAX_RULE_CHARS = 200
MAX_MESSAGE_BYTES = 8192
MAX_ANSWER_BYTES = 4096
# The keys a claim's decision record may have.
DECISION_KEYS = ('behavior', 'kind', 'answers', 'setMode', 'suggestionIndex', 'message', 'interrupt')
# A session id or tool use id that may name a file.
ID_RE = re.compile(r'^[A-Za-z0-9_-]{1,128}$')
INTERRUPTED = '[Request interrupted by user'


def now_ms():
    return int(time.time() * 1000)


def version_tuple(value):
    return tuple(int(p) for p in value.split('.')[:3])


def alive(pid):
    """Whether process pid runs (EPERM: it does, as someone else's)."""
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def read_json(path):
    """A JSON object from a file, or None."""
    try:
        with open(path, encoding='utf-8') as f:
            value = json.load(f)
        return value if isinstance(value, dict) else None
    except Exception:
        return None


def private_dir(path):
    """A real folder (not a symlink) of this user that no one else can read or write."""
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and (st.st_mode & 0o077) == 0


def web_ready():
    """Web access runs, with answer hooks on."""
    web = read_json(WEB_STATE)
    return web is not None and web.get('hookAnswers') is True and alive(web.get('pid'))


def inside(path, folder):
    path, folder = os.path.realpath(path), os.path.realpath(folder)
    return path == folder or path.startswith(folder.rstrip('/') + '/')


def tail_lines(path):
    """The whole lines in the last TAIL_BYTES of a file."""
    with open(path, 'rb') as f:
        f.seek(0, 2)
        size = f.tell()
        f.seek(max(0, size - TAIL_BYTES))
        lines = f.read().decode('utf-8', 'replace').splitlines()
    return lines[1:] if size > TAIL_BYTES else lines


def entries(path):
    """The transcript entries in the tail of path."""
    out = []
    for line in tail_lines(path):
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if isinstance(entry, dict):
            out.append(entry)
    return out


def session_version(path):
    """The Claude Code version the newest transcript entry names, or None."""
    try:
        found = entries(path)
    except Exception:
        return None
    for entry in reversed(found):
        value = entry.get('version')
        if isinstance(value, str) and re.match(r'^\d+\.\d+\.\d+', value):
            return re.match(r'^\d+\.\d+\.\d+', value).group(0)
    return None


def ms_of(value):
    """An ISO 8601 transcript timestamp in ms since the epoch, or None."""
    if not isinstance(value, str):
        return None
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp() * 1000)
    except Exception:
        return None


def short_id(value):
    """A tool_use_id or agent_id, or None when it is missing or malformed (as the status hook reads them)."""
    if isinstance(value, str) and 0 < len(value.strip()) <= 256:
        return value.strip()
    return None


def input_key(v):
    """
    A short hash of a tool input, to tell a PermissionRequest's call among PreToolUse's. The status hook computes it
    exactly this way. hashlib is imported here, as only PreToolUse and PermissionRequest need it.
    """
    import hashlib
    return hashlib.sha1(json.dumps(v, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()[:16]


def input_key_or_none(v):
    try:
        return input_key(v)
    except Exception:
        return None


def recent_tools(record):
    """The tool calls the status hook says started and have not finished (its recentTools), oldest first."""
    value = record.get('recentTools')
    out = []
    for e in value if isinstance(value, list) else []:
        if not isinstance(e, dict) or not short_id(e.get('id')) or not short_id(e.get('name')):
            continue
        entry = {'id': short_id(e['id']), 'name': short_id(e['name']), 'inputKey': e['inputKey'][:16] if isinstance(e.get('inputKey'), str) else ''}
        if short_id(e.get('agentId')):
            entry['agentId'] = short_id(e['agentId'])
        out.append(entry)
    return out


def match_recent(recent, name, agent, key):
    """
    The tool_use_id of the call a PermissionRequest is about, as the status hook finds it: the newest call of tool name
    by the same agent with the same input, else the only call of that tool by that agent, else None.
    """
    same = [e for e in recent if e['name'] == name and e.get('agentId') == agent]
    exact = [e for e in same if key and e['inputKey'] == key]
    if exact:
        return exact[-1]['id']
    return same[0]['id'] if len(same) == 1 else None


def first_line(value):
    lines = str(value or '').strip().splitlines()
    return lines[0] if lines else ''


def detail_of(tool, inp):
    """What the prompt is about, for the daemon to tell requests apart: a command, a path, the first question."""
    inp = inp if isinstance(inp, dict) else {}
    if tool == 'AskUserQuestion':
        questions = inp.get('questions')
        first = questions[0] if isinstance(questions, list) and questions and isinstance(questions[0], dict) else {}
        text = first_line(first.get('question'))
    elif tool == 'ExitPlanMode':
        text = first_line(inp.get('plan'))
    else:
        text = ''
        for key in ('command', 'file_path', 'notebook_path', 'path', 'pattern', 'url', 'query', 'description'):
            text = first_line(inp.get(key))
            if text:
                break
    return text[:DETAIL_CHARS]


def rule_of(suggestion):
    """
    The rule a permission suggestion adds, when it adds exactly one rule with content that fits ('' otherwise): the
    daemon looks for it in the dialog's row to know which suggestion the row grants.
    """
    rules = suggestion.get('rules') if isinstance(suggestion, dict) and suggestion.get('type') == 'addRules' else None
    if not isinstance(rules, list) or len(rules) != 1 or not isinstance(rules[0], dict):
        return ''
    content = rules[0].get('ruleContent')
    return content if isinstance(content, str) and 0 < len(content) <= MAX_RULE_CHARS else ''


def run(argv):
    import subprocess
    return subprocess.run(argv, capture_output=True, text=True, timeout=2).stdout


def parent_of(pid):
    """A process's parent pid and command name: from /proc where there is one, else from ps."""
    try:
        with open('/proc/%d/stat' % pid) as f:
            st = f.read()
        return int(st[st.rindex(')') + 2:].split()[1]), st[st.index('(') + 1:st.rindex(')')]
    except Exception:
        pass
    out = run(['ps', '-o', 'ppid=,comm=', '-p', str(pid)]).split(None, 1)
    return (int(out[0]), out[1].strip()) if len(out) == 2 else (None, '')


def claude_pid():
    """The Claude process (hooks run through a shell, so shell parents are skipped), as the status hook finds it."""
    test = os.environ.get('DEVDESK_TEST_CLAUDE_PID')
    if test and test.isdigit():
        return int(test)
    pid = os.getppid()
    for _ in range(3):
        try:
            parent, name = parent_of(pid)
        except Exception:
            return pid
        if parent is None or os.path.basename(name).lstrip('-') not in SHELLS:
            return pid
        pid = parent
    return pid


def write_private(path, value):
    """Writes a JSON file of mode 0600 atomically (a temporary file renamed over it)."""
    tmp = os.path.join(os.path.dirname(path), '.%s.%d.tmp' % (os.path.basename(path), os.getpid()))
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def create_settle(path, text):
    """Makes the request's settle file, which only one of the hook and web access can make. False when it exists."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    return True


def live_requests(folder):
    """How many requests in the session's folder have a hook process that still runs."""
    count = 0
    for name in os.listdir(folder):
        if name.endswith('.req.json'):
            request = read_json(os.path.join(folder, name))
            if request is not None and alive(request.get('pid')):
                count += 1
    return count


def mode_update(mode):
    return [{'type': 'setMode', 'mode': mode, 'destination': 'session'}]


def validate(d, tool, tool_input, suggestions, version):
    """
    The decision Claude Code gets for the claim's decision record d, or None when d is not one this prompt may get:
    an unknown key or kind, a kind the session's Claude Code does not take (SINCE), or a field the tool does not allow.
    Never a mode beyond auto, accept edits and default, and a rule only as one received suggestion, echoed as it came.
    """
    if not isinstance(d, dict) or any(k not in DECISION_KEYS for k in d):
        return None
    kind = d.get('kind')
    floor = SINCE.get(kind) if isinstance(kind, str) else None
    if floor is None or version_tuple(version) < version_tuple(floor):
        return None
    keys = set(d)
    asks, plan = tool == 'AskUserQuestion', tool == 'ExitPlanMode'
    behavior = d.get('behavior')
    if behavior == 'deny':
        if asks or kind != ('plan.feedback' if plan else 'permission.deny') or keys - {'behavior', 'kind', 'message', 'interrupt'}:
            return None
        message = d.get('message')
        if not isinstance(message, str) or not message or len(message.encode()) > MAX_MESSAGE_BYTES:
            return None
        out = {'behavior': 'deny', 'message': message}
        if 'interrupt' in d:
            if not isinstance(d['interrupt'], bool):
                return None
            out['interrupt'] = d['interrupt']
        return out
    if behavior != 'allow':
        return None
    if asks:
        if kind not in ('question.choice', 'question.text') or keys - {'behavior', 'kind', 'answers'} or not isinstance(tool_input, dict):
            return None
        questions = tool_input.get('questions')
        texts = set(q['question'] for q in questions if isinstance(q, dict) and isinstance(q.get('question'), str)) if isinstance(questions, list) else set()
        answers = d.get('answers')
        if not isinstance(answers, dict) or not answers:
            return None
        for question, answer in answers.items():
            if question not in texts or not isinstance(answer, str) or len(answer.encode()) > MAX_ANSWER_BYTES:
                return None
        return {'behavior': 'allow', 'updatedInput': dict(tool_input, answers=answers)}
    if plan:
        if kind != 'plan.approve' or keys - {'behavior', 'kind', 'setMode'} or not isinstance(tool_input, dict):
            return None
        out = {'behavior': 'allow', 'updatedInput': tool_input}
        if 'setMode' in d:
            if d['setMode'] not in ('default', 'acceptEdits', 'auto'):
                return None
            out['updatedPermissions'] = mode_update(d['setMode'])
        return out
    if kind == 'permission.allow' and not keys - {'behavior', 'kind'}:
        return {'behavior': 'allow'}
    if kind == 'permission.mode' and not keys - {'behavior', 'kind', 'setMode'} and d.get('setMode') == 'auto':
        return {'behavior': 'allow', 'updatedPermissions': mode_update('auto')}
    if kind == 'permission.rule' and not keys - {'behavior', 'kind', 'suggestionIndex'}:
        i = d.get('suggestionIndex')
        if isinstance(i, int) and not isinstance(i, bool) and 0 <= i < len(suggestions):
            return {'behavior': 'allow', 'updatedPermissions': [suggestions[i]]}
    return None


def our_claim(folder, ask):
    """
    The claim that decides this request, and its file name; (None, None) while there is none. That is the claim on its
    tool call (t-<id>) when made since the request, whoever made it, else any claim that names the request's nonce.
    """
    if ask['toolUseId']:
        name = 't-%s.claim.json' % ask['toolUseId']
        claim = read_json(os.path.join(folder, name))
        if claim is not None and (claim.get('nonce') == ask['nonce'] or (isinstance(claim.get('at'), int) and claim['at'] >= ask['createdAt'])):
            return claim, name
    for name in os.listdir(folder):
        if name.endswith('.claim.json'):
            claim = read_json(os.path.join(folder, name))
            if claim is not None and claim.get('nonce') == ask['nonce']:
                return claim, name
    return None, None


def claim_decision(claim, name, ask):
    """The decision to print for a claim that names this request, or None when the claim may not answer it."""
    key = claim.get('key')
    if claim.get('v') != 1 or claim.get('via') != 'hook' or claim.get('nonce') != ask['nonce'] or not isinstance(key, str) or name != key + '.claim.json':
        return None
    at = claim.get('at')
    if not isinstance(at, int) or isinstance(at, bool) or at < ask['createdAt']:
        return None
    # A claim on another tool call (t-<id>) is not ours, whatever nonce it names.
    if ask['toolUseId'] and key.startswith('t-') and key != 't-' + ask['toolUseId']:
        return None
    return validate(claim.get('decision'), ask['tool'], ask['input'], ask['suggestions'], ask['version'])


def still_open(ask, record, state):
    """
    False once the prompt is over by what the session record says: another session, a new process or turn, or (once
    the record showed this prompt's wait, so the waiter is armed) the wait gone.
    """
    if record is None or record.get('sessionId') != ask['sid']:
        return False
    for key in ('sessionStartedAt', 'turnStartedAt'):
        value = record.get(key)
        if isinstance(value, int) and value > ask['createdAt']:
            return False
    if ask['toolUseId']:
        waits = [record.get('wait')] + (record.get('waitsBelow') if isinstance(record.get('waitsBelow'), list) else [])
        shown = any(isinstance(w, dict) and w.get('toolUseId') == ask['toolUseId'] for w in waits)
    else:
        shown = record.get('state') == 'waiting'
    if shown:
        state['armed'] = True
        return True
    # Not armed yet: the status hook's own record of this prompt may still be on its way.
    return not state['armed']


def transcript_over(ask, path):
    """
    True once the transcript shows the prompt is over: the call's result, an interrupt (Esc, which runs no hook), or a
    prompt of the user's after the request was made.
    """
    for entry in entries(path):
        if entry.get('type') != 'user' or entry.get('isSidechain') or entry.get('isMeta'):
            continue
        content = (entry.get('message') or {}).get('content') if isinstance(entry.get('message'), dict) else None
        blocks = content if isinstance(content, list) else []
        if ask['toolUseId'] and any(isinstance(b, dict) and b.get('type') == 'tool_result' and b.get('tool_use_id') == ask['toolUseId'] for b in blocks):
            return True
        at = ms_of(entry.get('timestamp'))
        if at is None or at <= ask['createdAt']:
            continue
        if isinstance(content, str):
            return True
        texts = [b.get('text') for b in blocks if isinstance(b, dict) and b.get('type') == 'text' and isinstance(b.get('text'), str)]
        if any(INTERRUPTED in t for t in texts):
            return True
        if texts and not any(isinstance(b, dict) and b.get('type') == 'tool_result' for b in blocks):
            return True
    return False


def wait(ask, folder, record_path, transcript):
    """Waits for web access's claim on the request; the decision to print, or None to exit without one."""
    settle = os.path.join(folder, ask['nonce'] + '.settle')
    start = time.monotonic()
    next_check, next_tail = start + CHECK_EVERY_S, start + TAIL_EVERY_S
    state = {'armed': False}
    claims = True
    web_gone = None
    while True:
        if claims:
            if os.path.exists(settle):
                # Web access withdrew (it answers by keys instead): no claim is for this request any more.
                claims = False
            else:
                claim, name = our_claim(folder, ask)
                if claim is not None:
                    decision = claim_decision(claim, name, ask)
                    if decision is not None:
                        if create_settle(settle, 'taken'):
                            return decision
                    else:
                        # Someone answers by keys (a claim by keys, another request's), or the decision is not one
                        # this prompt may get: web access then answers by keys.
                        create_settle(settle, 'withdrawn')
                    claims = False
        t = time.monotonic()
        if t >= next_check:
            next_check = t + CHECK_EVERY_S
            if not alive(ask['claudePid']):
                return None
            if web_ready():
                web_gone = None
            elif web_gone is None:
                web_gone = t
            elif t - web_gone >= GRACE_S:
                return None
            if not still_open(ask, read_json(record_path), state):
                return None
        if t >= next_tail:
            next_tail = t + TAIL_EVERY_S
            try:
                if transcript_over(ask, transcript):
                    return None
            except OSError:
                pass
        if now_ms() > ask['deadline']:
            return None
        time.sleep(FAST_POLL_S if t - start < FAST_FOR_S else SLOW_POLL_S)


def main():
    data = json.load(sys.stdin)
    if not isinstance(data, dict) or data.get('hook_event_name') != 'PermissionRequest':
        return
    sid = data.get('session_id')
    if not isinstance(sid, str) or not ID_RE.match(sid):
        return
    # The gates, cheapest first: each failed one leaves the prompt to the dialog.
    if os.environ.get('DEVDESK_NO_ANSWER_HOOK') == '1':
        return
    pane = os.environ.get('TMUX_PANE')
    if not os.environ.get('TMUX') or not pane:
        return
    if not web_ready() or not private_dir(ANSWERS_DIR):
        return
    cwd = data.get('cwd') if isinstance(data.get('cwd'), str) and data.get('cwd') else os.getcwd()
    # A tool running in the session's folder could then write the claims itself.
    if inside(ANSWERS_DIR, cwd):
        return
    transcript = data.get('transcript_path')
    version = session_version(transcript) if isinstance(transcript, str) and transcript else None
    if not version or version_tuple(version) < version_tuple(MIN_VERSION):
        return
    folder = os.path.join(ANSWERS_DIR, sid)
    try:
        os.mkdir(folder, 0o700)
    except FileExistsError:
        pass
    if not private_dir(folder) or live_requests(folder) >= MAX_REQUESTS:
        return
    tool = data.get('tool_name') if isinstance(data.get('tool_name'), str) else ''
    tool_input = data.get('tool_input')
    agent = short_id(data.get('agent_id'))
    record_path = os.path.join(STATE_DIR, sid + '.json')
    record = read_json(record_path) or {}
    tool_use = match_recent(recent_tools(record), tool, agent, input_key_or_none(tool_input)) if record.get('sessionId') == sid else None
    tool_use = tool_use if tool_use and ID_RE.match(tool_use) else None
    raw = data.get('permission_suggestions')
    suggestions = raw if isinstance(raw, list) and all(isinstance(s, dict) for s in raw) else []
    mode = data.get('permission_mode')
    mode = 'default' if mode == 'manual' else mode
    nonce = os.urandom(16).hex()
    created = now_ms()
    ask = {'sid': sid, 'nonce': nonce, 'toolUseId': tool_use, 'tool': tool, 'input': tool_input, 'suggestions': suggestions,
           'version': version, 'claudePid': claude_pid(), 'createdAt': created, 'deadline': created + int(DEADLINE_S * 1000)}
    # What web access needs to match the request to the dialog it shows. The tool input and the suggestions themselves
    # stay in this process.
    request = {
        'v': 1, 'sessionId': sid, 'nonce': nonce, 'toolUseId': tool_use, 'toolName': tool, 'agentId': agent,
        'inputKey': input_key_or_none(tool_input), 'detail': detail_of(tool, tool_input),
        'suggestionCount': len(suggestions), 'suggestionRules': [rule_of(s) for s in suggestions[:8]],
        'permissionMode': mode if mode in ('default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions') else None,
        'claudeVersion': version, 'pid': os.getpid(), 'claudePid': ask['claudePid'], 'tmuxPane': pane,
        'createdAt': created, 'deadline': ask['deadline'],
    }
    path = os.path.join(folder, nonce + '.req.json')
    # Claude Code ends a hook that runs past its timeout with SIGTERM: exit through finally, removing the request.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        write_private(path, request)
        decision = wait(ask, folder, record_path, transcript)
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    if decision is not None:
        sys.stdout.write(json.dumps({'hookSpecificOutput': {'hookEventName': 'PermissionRequest', 'decision': decision}}, separators=(',', ':')))
        sys.stdout.flush()


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        pass
    sys.exit(0)
`;
