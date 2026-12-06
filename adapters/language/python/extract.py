#!/usr/bin/env python3
"""Structural extractor for the Unknot Python adapter.

Reads a JSON array of {"path": str, "text": str} from stdin and writes one JSON line per
file with raw structural data. It only ever calls ast.parse on the supplied text: it never
reads a file, never imports, compiles to a code object, or executes anything it is given.
Repository text is data; a failure on one file is reported for that file and never stops
the batch.
"""
import ast
import json
import re
import sys
import warnings

warnings.simplefilter('ignore')
sys.setrecursionlimit(3000)

MAX_CALLS = 500       # distinct call names kept per function
MAX_DETAIL = 1500     # call sites with arguments kept per file
MAX_ITEMS = 300       # sql / env / security entries kept per file
MAX_STR = 500

SQL_RE = re.compile(
    r'^\s*(?:SELECT\b.*?\bFROM\b|INSERT\s+(?:OR\s+\w+\s+)?INTO\b|UPDATE\s+[^\s;,()]+(?:\s+(?:AS\s+)?\w+)?\s+SET\b'
    r'|DELETE\s+FROM\s+[^\s;,()]+(?:\s+(?:AS\s+)?\w+)?\s*(?:$|;|\b(?:WHERE|USING|RETURNING)\b)'
    r'|WITH\b.*?\bAS\s*\(|(?:CREATE|ALTER)\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(?:TEMP(?:ORARY)?\s+)?'
    r'(?:TABLE|INDEX|VIEW|SEQUENCE|TRIGGER|FUNCTION|SCHEMA|EXTENSION|TYPE|DATABASE)\b)',
    re.I | re.S)

FUNC_TYPES = (ast.FunctionDef, ast.AsyncFunctionDef)
MATCH = getattr(ast, 'Match', None)
WILDCARD = getattr(ast, 'MatchAs', None)


def dotted(node):
    """Dotted name of a Name/Attribute chain, or None when the base is not a plain name."""
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
        return '.'.join(reversed(parts))
    return None


def unparse(node, limit=160):
    try:
        return ast.unparse(node)[:limit]
    except Exception:
        return '?'


def enc(node, depth=0):
    """Encode an expression as JSON: literals as-is, names as {ref}, calls as {call,args,kwargs}."""
    if isinstance(node, ast.Constant):
        v = node.value
        if isinstance(v, str):
            return v[:MAX_STR]
        if v is None or isinstance(v, (bool, int, float)):
            return v
        return {'expr': type(v).__name__}
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub) and isinstance(node.operand, ast.Constant) \
            and isinstance(node.operand.value, (int, float)):
        return -node.operand.value
    if isinstance(node, (ast.Name, ast.Attribute)):
        d = dotted(node)
        return {'ref': d} if d else {'expr': unparse(node)}
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        return [enc(e, depth + 1) for e in node.elts[:30]]
    if isinstance(node, ast.JoinedStr):
        return {'fstring': fstring_text(node)}
    if isinstance(node, ast.Call) and depth < 3:
        args, kwargs = call_args(node, depth + 1)
        return {'call': dotted(node.func) or '?', 'args': args, 'kwargs': kwargs}
    return {'expr': unparse(node)}


def call_args(call, depth=0):
    args = [enc(a, depth) for a in call.args[:20]]
    kwargs = {}
    for k in call.keywords[:30]:
        if k.arg is not None:
            kwargs[k.arg] = enc(k.value, depth)
    return args, kwargs


def fstring_text(node):
    out = []
    for v in node.values:
        if isinstance(v, ast.Constant) and isinstance(v.value, str):
            out.append(v.value)
        else:
            out.append('{}')
    return ''.join(out)[:MAX_STR]


def decorator_record(d):
    if isinstance(d, ast.Call):
        args, kwargs = call_args(d)
        return {'name': dotted(d.func) or unparse(d.func, 80), 'args': args, 'kwargs': kwargs, 'line': d.lineno}
    return {'name': dotted(d) or unparse(d, 80), 'args': [], 'kwargs': {}, 'line': d.lineno}


def is_stub(fn):
    """A body that does nothing: only a docstring, `...`, `pass` or `raise NotImplementedError`."""
    for st in fn.body:
        if isinstance(st, ast.Pass):
            continue
        if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant):
            continue
        if isinstance(st, ast.Raise) and 'NotImplementedError' in (unparse(st.exc, 80) if st.exc is not None else ''):
            continue
        return False
    return True


MAX_MEMBERS = 60
NAME_RE = re.compile(r'^[A-Za-z_][\w.]*$')


def annotation_class(a):
    """The class a parameter annotation names (`Order`, `m.Order`, `"Order"`, `Optional[Order]`, `Order | None`), else None."""
    if isinstance(a, ast.Constant) and isinstance(a.value, str) and NAME_RE.match(a.value.strip()):
        name = a.value.strip().split('.')[-1]
    elif isinstance(a, ast.Name):
        name = a.id
    elif isinstance(a, ast.Attribute):
        name = a.attr
    elif isinstance(a, ast.Subscript) and dotted(a.value) in ('Optional', 'typing.Optional'):
        return annotation_class(a.slice)
    elif isinstance(a, ast.BinOp) and isinstance(a.op, ast.BitOr):
        if isinstance(a.right, ast.Constant) and a.right.value is None:
            return annotation_class(a.left)
        if isinstance(a.left, ast.Constant) and a.left.value is None:
            return annotation_class(a.right)
        return None
    else:
        return None
    return name if name[:1].isupper() else None


def member_access(fn, self_name):
    """Own attributes a method reads or writes through `self`, and attributes it reads or writes (not calls)
    through a parameter annotated with a class: {'reads', 'writes', 'foreign': {Type: [...]}}."""
    a = fn.args
    typed = {}
    for p in a.posonlyargs + a.args + a.kwonlyargs:
        t = annotation_class(p.annotation) if p.annotation is not None and p.arg != self_name else None
        if t:
            typed[p.arg] = t
    called = set(id(x.func) for x in ast.walk(fn) if isinstance(x, ast.Call))
    reads, writes, foreign = set(), set(), {}
    for x in ast.walk(fn):
        if not (isinstance(x, ast.Attribute) and isinstance(x.value, ast.Name)):
            continue
        v = x.value.id
        if v == self_name:
            (writes if isinstance(x.ctx, (ast.Store, ast.Del)) else reads).add(x.attr)
        elif v in typed and id(x) not in called:
            foreign.setdefault(typed[v], set()).add(x.attr)
    out = {}
    if reads:
        out['reads'] = sorted(reads)[:MAX_MEMBERS]
    if writes:
        out['writes'] = sorted(writes)[:MAX_MEMBERS]
    if foreign:
        out['foreign'] = dict((k, sorted(foreign[k])[:MAX_MEMBERS]) for k in sorted(foreign))
    return out or None


JUMPS = ((ast.Return, 'return'), (ast.Raise, 'raise'), (ast.Continue, 'continue'), (ast.Break, 'break'))
MAX_UNREACHABLE = 20


def statement_lists(node):
    for field in ('body', 'orelse', 'finalbody'):
        val = getattr(node, field, None)
        if isinstance(val, list) and val and isinstance(val[0], ast.stmt):
            yield val
    for h in getattr(node, 'handlers', None) or []:
        yield h.body
    for c in getattr(node, 'cases', None) or []:
        yield c.body


def unreachable_in(fn):
    """Statements that follow return/raise/continue/break in the same body list.

    Only the first statement after the jump is recorded per list. Nested defs and classes
    are separate functions and are not entered; sibling bodies (else, except, case) are
    different lists, so a raise in one never makes another dead.
    """
    out = []

    def walk(stmts):
        for i, st in enumerate(stmts):
            if len(out) >= MAX_UNREACHABLE:
                return
            for typ, name in JUMPS:
                if isinstance(st, typ):
                    if i + 1 < len(stmts):
                        out.append({'line': stmts[i + 1].lineno, 'after': name})
                    break
            else:
                if not isinstance(st, FUNC_TYPES + (ast.ClassDef,)):
                    for sub in statement_lists(st):
                        walk(sub)
                continue
            return

    walk(fn.body)
    return out


class Metrics(object):
    """McCabe, Sonar-style cognitive complexity and max nesting for one function body."""

    def __init__(self):
        self.cc = 1
        self.cog = 0
        self.depth = 0
        self.skip = set()

    def run(self, fn):
        for s in fn.body:
            self.v(s, 0, 0)
        return self.cc, self.cog, self.depth

    def body(self, stmts, d, c):
        for s in stmts:
            self.v(s, d, c)

    def v(self, n, d, c):
        # d is structural depth (max_nesting); c is the cognitive nesting level, which try and
        # with do not raise (Sonar) but if/loops/except/match/ternary do.
        if isinstance(n, FUNC_TYPES + (ast.ClassDef,)):
            return  # nested definitions are measured on their own
        if isinstance(n, ast.If):
            self.depth = max(self.depth, d + 1)
            self.cc += 1
            self.cog += 1 + c
            self.v(n.test, d, c)
            self.body(n.body, d + 1, c + 1)
            first = n
            o = n.orelse
            while o:
                # An elif parses as a lone If in orelse that starts at the same column as its parent.
                if len(o) == 1 and isinstance(o[0], ast.If) and o[0].col_offset == first.col_offset:
                    e = o[0]
                    self.cc += 1
                    self.cog += 1
                    self.v(e.test, d, c)
                    self.body(e.body, d + 1, c + 1)
                    first = e
                    o = e.orelse
                else:
                    self.cog += 1
                    self.body(o, d + 1, c + 1)
                    break
        elif isinstance(n, (ast.For, ast.AsyncFor, ast.While)):
            self.depth = max(self.depth, d + 1)
            self.cc += 1
            self.cog += 1 + c
            for f in ('target', 'iter', 'test'):
                if getattr(n, f, None) is not None:
                    self.v(getattr(n, f), d, c)
            self.body(n.body, d + 1, c + 1)
            self.body(n.orelse, d + 1, c + 1)
        elif isinstance(n, ast.Try) or n.__class__.__name__ == 'TryStar':
            self.depth = max(self.depth, d + 1)
            self.body(n.body, d + 1, c)
            for h in n.handlers:
                self.cc += 1
                self.cog += 1 + c
                if h.type is not None:
                    self.v(h.type, d, c)
                self.body(h.body, d + 1, c + 1)
            self.body(n.orelse, d + 1, c)
            self.body(n.finalbody, d + 1, c)
        elif isinstance(n, (ast.With, ast.AsyncWith)):
            self.depth = max(self.depth, d + 1)
            for i in n.items:
                self.v(i.context_expr, d, c)
            self.body(n.body, d + 1, c)
        elif MATCH is not None and isinstance(n, MATCH):
            self.depth = max(self.depth, d + 1)
            self.cog += 1 + c
            self.v(n.subject, d, c)
            for case in n.cases:
                wild = isinstance(case.pattern, WILDCARD) and case.pattern.pattern is None and case.guard is None
                if not wild:
                    self.cc += 1
                if case.guard is not None:
                    self.v(case.guard, d, c)
                self.body(case.body, d + 1, c + 1)
        elif isinstance(n, ast.IfExp):
            self.cc += 1
            self.cog += 1 + c
            self.v(n.test, d, c)
            self.v(n.body, d, c + 1)
            self.v(n.orelse, d, c + 1)
        elif isinstance(n, ast.BoolOp):
            self.cc += len(n.values) - 1
            if id(n) not in self.skip:
                self.cog += 1
            for val in n.values:
                if isinstance(val, ast.BoolOp) and type(val.op) is type(n.op):
                    self.skip.add(id(val))
                self.v(val, d, c)
        elif isinstance(n, ast.comprehension):
            self.cc += 1 + len(n.ifs)
            for ch in ast.iter_child_nodes(n):
                self.v(ch, d, c)
        else:
            for ch in ast.iter_child_nodes(n):
                self.v(ch, d, c)


def is_type_checking(t):
    return (isinstance(t, ast.Name) and t.id == 'TYPE_CHECKING') or \
        (isinstance(t, ast.Attribute) and t.attr == 'TYPE_CHECKING')


def is_entry_script(text, tree):
    if text.startswith('#!'):
        return True
    for n in tree.body:
        if isinstance(n, ast.If) and isinstance(n.test, ast.Compare) and len(n.test.ops) == 1 \
                and isinstance(n.test.ops[0], ast.Eq) and len(n.test.comparators) == 1:
            sides = [n.test.left, n.test.comparators[0]]
            if any(isinstance(x, ast.Name) and x.id == '__name__' for x in sides) and \
                    any(isinstance(x, ast.Constant) and x.value == '__main__' for x in sides):
                return True
    return False


def numeric_builtins_unshadowed(tree):
    """Only interpret a numeric type guard when all three builtin names keep their usual meaning."""
    names = {'type', 'int', 'float'}
    for item in ast.walk(tree):
        if isinstance(item, ast.Name) and ((isinstance(item.ctx, (ast.Store, ast.Del)) and item.id in names)
                                          or item.id in ('globals', 'locals', 'exec', '__builtins__')):
            return False
        if getattr(item, 'name', None) in names or getattr(item, 'rest', None) in names:
            return False
        if isinstance(item, ast.Attribute) and isinstance(item.ctx, (ast.Store, ast.Del)) and item.attr in names:
            return False
        if isinstance(item, ast.arg) and item.arg in names:
            return False
        if isinstance(item, ast.alias) and (item.name == '*' or (item.asname or item.name.split('.')[0]) in names):
            return False
    return True


def guarded_number(st, parameters):
    """if type(arg) is not int/float: raise ... leaves an exact builtin on fallthrough."""
    if not isinstance(st, ast.If) or st.orelse or len(st.body) != 1 or not isinstance(st.body[0], ast.Raise):
        return None
    test = st.test
    if not (isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.IsNot)):
        return None
    call, typ = test.left, test.comparators[0]
    if (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == 'type'
            and not call.keywords and len(call.args) == 1 and isinstance(call.args[0], ast.Name)
            and call.args[0].id in parameters and isinstance(typ, ast.Name) and typ.id in ('int', 'float')):
        return call.args[0].id
    return None


def statement_flow(n, parameters, builtin_guards):
    if len(n.body) > 256:
        return {'reason': 'The function exceeds the statement analysis limit.'}
    numeric = set()
    bound = set(parameters)
    statements = []
    writing = False
    expression_nodes = 0
    for st in n.body:
        write, exit_kind, reads = None, 'next', []
        guard = guarded_number(st, parameters) if builtin_guards and not writing else None
        if guard:
            exit_kind = 'guard'
            reads.append(guard)
            numeric.add(guard)
        else:
            if isinstance(st, ast.Assign):
                if len(st.targets) != 1 or not isinstance(st.targets[0], ast.Name):
                    return {'reason': 'A write may mutate an object through an alias.'}
                write = st.targets[0].id
                if write in bound and write not in numeric:
                    return {'reason': 'Rebinding this local may release an object with unknown effects.'}
                writing = True
            elif isinstance(st, ast.Return):
                exit_kind = 'return'
            elif isinstance(st, ast.Try) and st.finalbody:
                return {'reason': 'A finally block introduces a cleanup boundary.'}
            elif isinstance(st, (ast.If, ast.For, ast.While, ast.With, ast.Raise, ast.Try)):
                return {'reason': 'A branch, early exit or cleanup boundary has unresolved control flow.'}
            else:
                return {'reason': 'A call, mutation or unsupported statement has unresolved effects.'}
            primitive, operated = True, False
            pending = [st.value]
            while pending:
                expression_nodes += 1
                if expression_nodes > 4096:
                    return {'reason': 'The function exceeds the expression analysis limit.'}
                value = pending.pop()
                if isinstance(value, ast.Name):
                    reads.append(value.id)
                    primitive = primitive and value.id in numeric
                elif isinstance(value, ast.Constant) and type(value.value) in (int, float):
                    pass
                elif isinstance(value, ast.BinOp) and isinstance(value.op, (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Mod)):
                    if isinstance(value.op, (ast.Div, ast.Mod)) and not (
                            isinstance(value.right, ast.Constant) and type(value.right.value) in (int, float)
                            and value.right.value != 0):
                        return {'reason': 'Division by an unproven divisor introduces an exceptional exit.'}
                    operated = True
                    pending.extend([value.right, value.left])
                else:
                    return {'reason': 'A call, attribute access or unsupported expression has unresolved effects.'}
            if operated and not primitive:
                return {'reason': 'Arithmetic may invoke an overloaded operator on an input of unknown type.'}
            if write:
                bound.add(write)
                if primitive:
                    numeric.add(write)
                else:
                    numeric.discard(write)
        statements.append({'start': st.lineno, 'end': st.end_lineno, 'reads': reads, 'write': write,
                           'exit': exit_kind, 'effect': 'local'})
    return {'parameters': parameters, 'statements': statements}


class Analyzer(object):
    def __init__(self, path, text, tree):
        self.path = path
        self.tree = tree
        self.numeric_guards = 'type' in text and numeric_builtins_unshadowed(tree)
        self.functions = []
        self.classes = []
        self.imports = []
        self.type_checking = 0
        self.sql = []
        self.env = []
        self.security = []
        self.detail = []
        self.module_calls = []
        self.module_call_set = set()
        self.assign_of = {}
        # Occurrences of each name as a Name or attribute in the file: a function referenced
        # by value (`map(total)`, a callback, a registry dict) is used even with no call.
        # Module-level string constants (GUC = "app.current_org"): interpolating one of these
        # into SQL is not injection, because the value is fixed in the source.
        self.str_consts = set()
        for st in getattr(tree, 'body', []):
            if isinstance(st, ast.Assign) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
                for t in st.targets:
                    if isinstance(t, ast.Name):
                        self.str_consts.add(t.id)
            elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and isinstance(st.value, ast.Constant) \
                    and isinstance(st.value.value, str):
                self.str_consts.add(st.target.id)
        self.name_counts = {}
        # Dotted module paths in strings (Django/DRF settings, Celery, entry-point maps):
        # link resolves them to repository modules, which are then referenced, not dead.
        self.dotted_strings = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and len(self.dotted_strings) < 200 \
                    and DOTTED_RE.match(node.value):
                self.dotted_strings.add(node.value)
        for node in ast.walk(tree):
            key = node.id if isinstance(node, ast.Name) else node.attr if isinstance(node, ast.Attribute) else None
            if key is not None:
                self.name_counts[key] = self.name_counts.get(key, 0) + 1
        self.docs = set()
        self.stack = []  # (kind, qual, record)
        self.fn_calls = {}
        for n in ast.walk(tree):
            if isinstance(n, (ast.Module, ast.ClassDef) + FUNC_TYPES) and n.body:
                f = n.body[0]
                if isinstance(f, ast.Expr) and isinstance(f.value, ast.Constant) and isinstance(f.value.value, str):
                    self.docs.add(id(f.value))

    def qual(self, name):
        return (self.stack[-1][1] + '.' + name) if self.stack else name

    def scope_fn(self):
        for kind, qual, _ in reversed(self.stack):
            if kind == 'fn':
                return qual
            if kind == 'cls':
                return None
        return None

    def owner_class(self):
        if self.stack and self.stack[-1][0] == 'cls':
            return self.stack[-1][1]
        return None

    def add_sec(self, kind, line, **extra):
        if len(self.security) < MAX_ITEMS:
            rec = {'kind': kind, 'line': line, 'scope': self.scope_fn()}
            rec.update(extra)
            self.security.append(rec)

    def run(self):
        self.visit(self.tree)

    # -- generic walk -----------------------------------------------------------------
    def visit(self, n):
        if isinstance(n, FUNC_TYPES):
            return self.on_function(n)
        if isinstance(n, ast.ClassDef):
            return self.on_class(n)
        if isinstance(n, ast.If) and is_type_checking(n.test):
            self.visit(n.test)
            self.type_checking += 1
            for ch in n.body:
                self.visit(ch)
            self.type_checking -= 1
            for ch in n.orelse:
                self.visit(ch)
            return
        if isinstance(n, ast.Import):
            for a in n.names:
                self.imports.append(self.mark({'kind': 'import', 'level': 0, 'module': a.name, 'as': a.asname, 'names': [], 'line': n.lineno}))
        elif isinstance(n, ast.ImportFrom):
            self.imports.append(self.mark({'kind': 'from', 'level': n.level or 0, 'module': n.module or '',
                                           'names': [{'name': a.name, 'as': a.asname} for a in n.names], 'line': n.lineno}))
        elif isinstance(n, ast.Assign):
            if isinstance(n.value, ast.Call) and len(n.targets) == 1:
                t = n.targets[0]
                self.assign_of[id(n.value)] = (t.id if isinstance(t, ast.Name) else None, None)
        elif isinstance(n, ast.AnnAssign):
            if isinstance(n.value, ast.Call):
                t = n.target
                self.assign_of[id(n.value)] = (t.id if isinstance(t, ast.Name) else None, unparse(n.annotation, 120))
        elif isinstance(n, ast.Call):
            self.on_call(n)
        elif isinstance(n, ast.Subscript):
            self.on_subscript(n)
        elif isinstance(n, ast.Constant):
            if isinstance(n.value, str) and id(n) not in self.docs:
                self.on_string(n.value, n.lineno)
            return
        elif isinstance(n, ast.JoinedStr):
            self.on_string(fstring_text(n), n.lineno)
            for v in n.values:
                if isinstance(v, ast.FormattedValue):
                    self.visit(v)
            return
        for ch in ast.iter_child_nodes(n):
            self.visit(ch)

    def mark(self, rec):
        # Imports inside a function body are the standard way to break an import cycle;
        # imports under `if TYPE_CHECKING:` never run.
        if any(k == 'fn' for k, _, _ in self.stack):
            rec['lazy'] = True
        if self.type_checking:
            rec['type_only'] = True
        return rec

    def on_string(self, s, line):
        if len(self.sql) < MAX_ITEMS and len(s) >= 12 and SQL_RE.match(s):
            self.sql.append({'line': line, 'text': s[:MAX_STR]})

    def on_subscript(self, n):
        if dotted(n.value) in ('os.environ', 'environ') and isinstance(n.slice, ast.Constant) \
                and isinstance(n.slice.value, str) and len(self.env) < MAX_ITEMS:
            self.env.append({'name': n.slice.value, 'line': n.lineno, 'required': True})

    def on_function(self, n):
        qual = self.qual(n.name)
        parent = self.stack[-1][1] if self.stack else None
        in_class = bool(self.stack) and self.stack[-1][0] == 'cls'
        decs = [decorator_record(d) for d in n.decorator_list]
        names = [d['name'] for d in decs]
        a = n.args
        params = [p.arg for p in a.posonlyargs + a.args + a.kwonlyargs]
        if a.vararg:
            params.append('*' + a.vararg.arg)
        if a.kwarg:
            params.append('**' + a.kwarg.arg)
        if in_class and params and params[0] in ('self', 'cls') and 'staticmethod' not in names:
            params = params[1:]
        # Required parameters: positional ones without a default, and keyword-only ones
        # without a default. Optional keyword-only parameters (`*, x=None`) cannot be
        # passed in the wrong order, so they do not count toward a long parameter list.
        positional = a.posonlyargs + a.args
        n_pos_defaults = len(a.defaults)
        required_pos = positional[:len(positional) - n_pos_defaults] if n_pos_defaults else positional
        required = [p.arg for p in required_pos] + [k.arg for k, d in zip(a.kwonlyargs, a.kw_defaults) if d is None]
        if in_class and required and required[0] in ('self', 'cls') and 'staticmethod' not in names:
            required = required[1:]
        kind = 'method' if in_class else 'function'
        for want in ('staticmethod', 'classmethod', 'property'):
            if in_class and want in names:
                kind = want
        try:
            cc, cog, depth = Metrics().run(n)
        except RecursionError:
            cc, cog, depth = 1, 0, 0
        end = getattr(n, 'end_lineno', n.lineno) or n.lineno
        rec = {'name': n.name, 'qual': qual, 'parent': parent, 'in_class': in_class, 'kind': kind,
               'start_line': n.lineno, 'end_line': end, 'params': params, 'params_required': len(required), 'cyclomatic': cc, 'cognitive': cog,
               'max_nesting': depth, 'decorators': decs, 'async': isinstance(n, ast.AsyncFunctionDef),
               'returns': unparse(n.returns, 120) if n.returns is not None else None, 'calls': [],
               'stub': is_stub(n), 'unreachable': unreachable_in(n), 'name_occurrences': self.name_counts.get(n.name, 0)}
        if in_class:
            first = (n.args.posonlyargs + n.args.args)[:1]
            self_name = first[0].arg if first and 'staticmethod' not in names else None
            access = member_access(n, self_name)
            if access:
                rec['member_access'] = access
        if end - n.lineno >= 3:
            rec['statement_flow'] = statement_flow(n, params, self.numeric_guards)
        self.functions.append(rec)
        self.fn_calls[qual] = (rec, set())
        for d in n.decorator_list:
            self.visit(d)
        for dflt in a.defaults + [x for x in a.kw_defaults if x is not None]:
            self.visit(dflt)
        self.stack.append(('fn', qual, rec))
        for s in n.body:
            self.visit(s)
        self.stack.pop()

    def on_class(self, n):
        qual = self.qual(n.name)
        assigns = {}
        for s in n.body:
            if len(assigns) >= 60:
                break
            if isinstance(s, ast.Assign) and len(s.targets) == 1 and isinstance(s.targets[0], ast.Name):
                assigns[s.targets[0].id] = enc(s.value)
            elif isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name) and s.value is not None:
                assigns[s.target.id] = enc(s.value)
        kws = {k.arg: enc(k.value) for k in n.keywords if k.arg}
        end = getattr(n, 'end_lineno', n.lineno) or n.lineno
        self.classes.append({'name': n.name, 'qual': qual, 'parent': self.stack[-1][1] if self.stack else None,
                             'start_line': n.lineno, 'end_line': end,
                             'bases': [dotted(b) or unparse(b, 80) for b in n.bases],
                             'keywords': kws, 'decorators': [decorator_record(d) for d in n.decorator_list],
                             'assigns': assigns})
        for d in n.decorator_list:
            self.visit(d)
        for b in n.bases:
            self.visit(b)
        self.stack.append(('cls', qual, None))
        for s in n.body:
            self.visit(s)
        self.stack.pop()

    # -- calls ------------------------------------------------------------------------
    def on_call(self, n):
        name = dotted(n.func)
        line = n.lineno
        fn = self.scope_fn()
        if name:
            if fn is not None:
                rec, seen = self.fn_calls[fn]
                if name not in seen and len(seen) < MAX_CALLS:
                    seen.add(name)
                    rec['calls'].append(name)
            elif name not in self.module_call_set and len(self.module_call_set) < MAX_CALLS:
                self.module_call_set.add(name)
                self.module_calls.append(name)
            self.on_named_call(n, name, line)
        self.on_execute(n, line)
        if (n.args or n.keywords or id(n) in self.assign_of) and name and len(self.detail) < MAX_DETAIL:
            args, kwargs = call_args(n)
            tgt, ann = self.assign_of.get(id(n), (None, None))
            self.detail.append({'name': name, 'args': args, 'kwargs': kwargs, 'line': line, 'scope': fn,
                                'owner_class': self.owner_class(), 'assign': tgt, 'ann': ann})

    def on_named_call(self, n, name, line):
        kw = {k.arg: k.value for k in n.keywords if k.arg}
        if name in ('os.getenv', 'getenv', 'os.environ.get', 'environ.get') and n.args \
                and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str) and len(self.env) < MAX_ITEMS:
            self.env.append({'name': n.args[0].value, 'line': line, 'required': False})
        if name.startswith('subprocess.') or name in ('Popen', 'run', 'call', 'check_call', 'check_output'):
            sh = kw.get('shell')
            if isinstance(sh, ast.Constant) and sh.value is True:
                self.add_sec('shell_true', line, name=name)
        if name == 'os.system':
            self.add_sec('os_system', line, name=name)
        elif name in ('os.popen', 'popen'):
            self.add_sec('os_popen', line, name=name)
        elif name in ('eval', 'exec'):
            self.add_sec(name, line, name=name)
        elif name in ('pickle.loads', 'pickle.load', 'cPickle.loads', 'cPickle.load', '_pickle.loads', '_pickle.load'):
            self.add_sec('pickle_load', line, name=name)
        elif name in ('marshal.loads', 'marshal.load'):
            self.add_sec('marshal_load', line, name=name)
        elif name == 'yaml.unsafe_load':
            self.add_sec('yaml_unsafe_load', line, name=name)
        elif name == 'yaml.load':
            loader = kw.get('Loader')
            if loader is None and len(n.args) > 1:
                loader = n.args[1]
            text = unparse(loader) if loader is not None else ''
            if 'SafeLoader' not in text:
                self.add_sec('yaml_unsafe_load', line, name=name)

    def on_execute(self, n, line):
        f = n.func
        if not (isinstance(f, ast.Attribute) and f.attr in ('execute', 'executemany', 'executescript', 'raw')) or not n.args:
            return
        a = n.args[0]
        how = None
        if isinstance(a, ast.JoinedStr) and any(isinstance(v, ast.FormattedValue) for v in a.values):
            fv = [v.value for v in a.values if isinstance(v, ast.FormattedValue)]
            if not all(isinstance(x, ast.Name) and x.id in self.str_consts for x in fv):
                how = 'fstring'
        elif isinstance(a, ast.BinOp) and isinstance(a.op, ast.Mod) and isinstance(a.left, ast.Constant) \
                and isinstance(a.left.value, str):
            how = 'percent'
        elif isinstance(a, ast.BinOp) and isinstance(a.op, ast.Add) and (
                (isinstance(a.left, ast.Constant) and isinstance(a.left.value, str) and not isinstance(a.right, ast.Constant))
                or (isinstance(a.right, ast.Constant) and isinstance(a.right.value, str) and not isinstance(a.left, ast.Constant))):
            how = 'concat'
        elif isinstance(a, ast.Call) and isinstance(a.func, ast.Attribute) and a.func.attr == 'format' \
                and isinstance(a.func.value, ast.Constant) and isinstance(a.func.value.value, str):
            how = 'format'
        if how:
            self.add_sec('sql_injection', line, name=dotted(f) or f.attr, how=how)


DOTTED_RE = re.compile(r'^[A-Za-z_]\w*(\.[A-Za-z_]\w*){1,8}$')


def module_statements(body):
    for st in body:
        yield st
        if not isinstance(st, (ast.ClassDef,) + FUNC_TYPES):
            for sub in statement_lists(st):
                yield from module_statements(sub)


def target_names(target):
    if isinstance(target, ast.Name):
        yield target.id
    elif isinstance(target, (ast.List, ast.Tuple)):
        for item in target.elts:
            yield from target_names(item)
    elif isinstance(target, ast.Starred):
        yield from target_names(target.value)


def module_exports(body):
    """Identify forwarding-only modules and names available to a star import."""
    names = set()
    explicit = None
    has_star = False
    forwards = False
    pure = True
    for i, st in enumerate(module_statements(body)):
        if i == 0 and isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
            continue
        if isinstance(st, ast.ImportFrom):
            if not st.level and st.module == '__future__':
                continue
            forwards = True
            has_star |= any(a.name == '*' for a in st.names)
            names.update(a.asname or a.name for a in st.names if a.name != '*')
            continue
        targets = []
        if isinstance(st, ast.Assign):
            targets = st.targets
        elif isinstance(st, (ast.AnnAssign, ast.AugAssign, ast.For, ast.AsyncFor)):
            targets = [st.target]
        elif isinstance(st, (ast.With, ast.AsyncWith)):
            targets = [item.optional_vars for item in st.items]
        value = getattr(st, 'value', None)
        if len(targets) == 1 and isinstance(targets[0], ast.Name) and targets[0].id == '__all__' \
                and isinstance(value, (ast.List, ast.Tuple)) \
                and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in value.elts):
            if not isinstance(st, ast.AugAssign):
                explicit = {e.value for e in value.elts}
                continue
            if explicit is not None and isinstance(st.op, ast.Add):
                explicit.update(e.value for e in value.elts)
        pure = False
        if isinstance(st, (ast.ClassDef,) + FUNC_TYPES):
            names.add(st.name)
        elif isinstance(st, ast.Import):
            names.update(a.asname or a.name.split('.')[0] for a in st.names)
        else:
            for target in targets:
                names.update(target_names(target))

    public = {name for name in names if not name.startswith('_')}
    reexports = (has_star or public) if explicit is None else explicit and (has_star or explicit & names)
    barrel = pure and forwards and reexports
    # A pure star barrel can be traced through its routes. For terminal suppliers,
    # retain the known public names even when the star import adds unknown ones.
    star_exports = explicit if explicit is not None else None if barrel and has_star else public or None
    return {
        **({'barrel': True} if barrel else {}),
        **({'star_exports': sorted(star_exports)} if star_exports is not None else {}),
    }


def analyze(path, text):
    tree = ast.parse(text, filename='<unknot>')
    an = Analyzer(path, text, tree)
    an.run()
    lines = text.splitlines()
    sloc = sum(1 for ln in lines if ln.strip() and not ln.strip().startswith('#'))
    return {'path': path, 'loc': len(lines), 'sloc': sloc, 'functions': an.functions, 'classes': an.classes,
            'imports': an.imports, 'calls': an.module_calls, 'calls_detail': an.detail, 'sql': an.sql,
            'env': an.env, 'security': an.security, 'entry_script': is_entry_script(text, tree),
            'dotted_strings': sorted(an.dotted_strings), **module_exports(tree.body)}


def process(item):
    path = item.get('path') if isinstance(item, dict) else None
    if not isinstance(path, str):
        return None
    text = item.get('text')
    if not isinstance(text, str):
        return {'path': path, 'error': {'line': 0, 'msg': 'text is not a string'}}
    try:
        return analyze(path, text)
    except SyntaxError as e:
        return {'path': path, 'error': {'line': int(e.lineno or 0), 'msg': str(e.msg)[:200]}}
    except BaseException as e:  # never let one hostile file end the batch
        if isinstance(e, KeyboardInterrupt):
            raise
        return {'path': path, 'error': {'line': 0, 'msg': '%s: %s' % (type(e).__name__, str(e)[:160])}}


def main():
    try:
        items = json.loads(sys.stdin.buffer.read().decode('utf-8', 'replace'))
        if not isinstance(items, list):
            raise ValueError('input must be a JSON array')
    except Exception as e:
        sys.stderr.write('extract.py: bad input: %s\n' % e)
        return 2
    out = sys.stdout
    for item in items:
        rec = process(item)
        if rec is not None:
            out.write(json.dumps(rec, ensure_ascii=True, separators=(',', ':')) + '\n')
    out.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
