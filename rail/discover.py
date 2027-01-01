"""Read-only ASAR discovery and reversible encodings. No executable probes."""
import hashlib
import os
import json
import plistlib
import re
import stat
import struct
from pathlib import Path
from collections import deque
from html.parser import HTMLParser

APP = Path('/Applications/Orca.app')
IDENT = r'[a-zA-Z_$][a-zA-Z0-9_$]*'
START = '/*mission-board:rail-v2*/'
END = '/*mission-board:end*/'
BLOCK = re.compile(re.escape(START) + r'.*?' + re.escape(END), re.S)
ENTRY = '__localMissionBoardEntry'
DEPS = 'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f='
DEPS_END = ')))=>i.map(i=>d[i]);'
PACKED_END = '.split("|").map(p=>"./"+p)'
MIXED_END = '.split("|").map(p=>"./"+p+(p.endsWith(".css")?"":".js"))'
# The picker uses additional signed chunks. Recover space for the bindings
# from repeated words in the Vite path table. Tokens cannot occur in NAME.
LEGACY_WORDS = (('!', 'workspace'), ('@', 'runtime'), ('~', 'use-'), ('%', 'worktree'), ('^', 'terminal'))
# Preserve the exact table syntax emitted by earlier picker builds when
# reading an installation. New tables also compress common chat entry names.
PICKER_WORDS = LEGACY_WORDS + (('#', 'native-chat-'), ('&', 'agent-'))
WORDS = PICKER_WORDS + ((':','host'), (';','session'), ('+','bot'), ('=','structured'),
                        (',','status'), ('?','browser'), ('/','file'), ('>','project'))
LEGACY_EXPAND = ''.join('.replaceAll("'+token+'","'+word+'")' for token,word in LEGACY_WORDS)
PICKER_EXPAND = ''.join('.replaceAll("'+token+'","'+word+'")' for token,word in PICKER_WORDS)
EXPAND = ''.join('.replaceAll("'+token+'","'+word+'")' for token,word in WORDS)
# Versioned, flat dictionary for the native drawer. Each token stands for
# ASCII literal text, never another token. Keep old table formats readable
# and compare all reconstructed paths with the signed table before writing.
DRAWER_WORDS=(
    'orkspace|ion-|native-chat-|ent-|er-|ent|runtime-|use-|tion|orktree|terminal-|bot-|ialog-|st-|ed-|'
    '-co|erminal|te-|al-|alog|age-|ect|file-|status-|ettings|open-|ard-|ess|ce-|-re|NativeChat|structur|'
    'editor-|idebar|search-|text-|markdown|window|ing-|lugin|label-|ctivity|ccount|ai-vault-|wsl-|view|'
    'brows|etup|target|link-|es-|anel-|check|launch-|utton-|chat-|Bot|ntrol|hread|pro|tab-|failure-|antigravity-|'
    'serv|name-|bility-|ource|line|group|con|git-|Update|sta|github-|-cleanup-|ridge-|path-|ompos|le-|'
    'activ|ow-|urfa|tor|port-|cli|automat|skill-|fold|ight|display-|-switch-|navigat|layout-|fresh-|py-|'
    'own|item|ttachm|ommand|ermiss|distro|close-|Menu|scroll-|rea|branch-|ry-|remo|-ho|error|chang|ail|'
    'work|upda|repo|referen|default-|atch-|ack|ve-|round-|out|ver|pane-|ode|menu-|jira-|board|re-|que|'
    'me-|ele|Noti|Host|or-|ick|gitlab-|ublish|shortcut|load|irtualiz|environm|end|dictat|appearan|Status|'
    'Cont|res|pair|ows-|new-|loc|dge-|ts-|orca-|left-|ions-|in-|focus|drop-|aunch|ark|toa|mermaid-diagram-expand|'
    'mbobox-|labels|extens|act|Unified|Folder|AiVault|nt-|Pro|ssh-|snapshot|sign-|rat|pla|noti|nfirm|'
    'manag|highl|for|circ|cache|Share|Item|Intro|Card|age|web-|visi|vid|sour|sel|script|scope-|run-|mpt|'
    'mit-|ing|ers-|dashbo|behavi|View|FileExplor|Conn|Chat|up-|rich-|palet|ord|ield-|escape-|ership-|'
    'earch|drag-|diff-|WslMove|Skill|Feature|link|key-|ext|et-|ask-|RemoteSer|rt-|pre|par|off|gra|use|'
    'tree-|stop|size-|plus|ort|oom-|ool|mpos|machine-|issue-|gist|fil|en-|ebhook|eams|draft|de-|ar-|apabilit|'
    'and|add|SignIn|mat|ll-|ind|ead|cla|ash|-ca|typ|time|system-|reve|ope|nput|log-|ion|inte|host|app|'
    'StructuredAg|Step|Disc|Cleanup|-ag|witch|unsav|summa|sleep|sha|retir|pas|ot-|on-|mutat|ict|feren|'
    'diagnostics|com|arr|Add|-step|-li|url-|tribut|sync|sett'
)
DRAWER_PREFIX='((d,s)=>s.replace(/[Ā-˿]/g,k=>d[k.charCodeAt(0)-256]))("'+DRAWER_WORDS+'".split("|"),'
DRAWER_SUFFIX=')'+MIXED_END
DRAWER_TABLE=str.maketrans({chr(i+256):word for i,word in enumerate(DRAWER_WORDS.split('|'))})
# The original dictionary remains readable for rollback. Assign frequent
# entries a printable, one-byte delimiter that cannot occur in a file name.
# Each token expands exactly once. No input from the guest is used here.
SHORT_TOKENS=" !#%&'()*+,/:;<=>?@[]^{}`~"
SHORT_WORDS='er-|ion-|ent-|-C|st-|-B|ed-|use-|-D|te-|-co|ect|bot-|orkspace|ess|ce-|ent|es-|age-|orktree|-re|Bot|runtime-|ialog-|al-|pro'.split('|')
FULL_WORDS=DRAWER_WORDS.split('|')+['-B','-C','-D']
TOKEN_ORDER=SHORT_WORDS+[w for w in FULL_WORDS if w not in SHORT_WORDS]
TOKENS=SHORT_TOKENS+''.join(chr(256+i) for i in range(len(TOKEN_ORDER)-len(SHORT_TOKENS)))
DRAWER_ENCODE=dict(zip(TOKEN_ORDER,TOKENS))
DRAWER_DECODE=str.maketrans({v:k for k,v in DRAWER_ENCODE.items()})
# Vite's common B/C/D-prefixed JS hashes are fixed-width. A reserved
# token plus seven uncompressed characters implies an entry boundary, so
# most JS entries need no separator. CSS and other names stay explicit.
HASH_MARKS={ch:DRAWER_ENCODE['-'+ch] for ch in 'BCD'}
HASH_TAIL="(["+''.join(HASH_MARKS.values())+r"][A-Za-z0-9_-]{7})(?=.)"
HASH_WORDS=[w[1:] if w in ('-B','-C','-D') else w for w in TOKEN_ORDER]
HASH_DECODE=str.maketrans(dict(zip(TOKENS,HASH_WORDS)))


def compact_prefix(words, expand=''):
    return ('((d,t,s)=>s'+expand+'.replace(/[^a-zA-Z0-9_.$|-]/g,k=>d[k<"Ā"?t.indexOf(k):k.charCodeAt(0)-'+
            str(256-len(SHORT_TOKENS))+']))("'+ '|'.join(words)+'".split("|"),'+json.dumps(SHORT_TOKENS)+',')


COMPACT_PREFIX=compact_prefix(TOKEN_ORDER)
HASH_PREFIX=compact_prefix(HASH_WORDS,'.replace(/'+HASH_TAIL+'/g,"$1|")')
NAME = re.compile(r'[A-Za-z0-9_.$-]+')
BADGE_MARK = '/*mission-board:badges*/'
BADGE_END = '.split("|").map(p=>"./"+p+".js")'
BADGE_FILE_324 = 'I18nProvider-BPrCT72Y.js'
# The 324 rail includes the native read bridge. Bot badges remain opt-in.
BADGE_RAIL_324 = (
    '1.4.324', None,
    '38dde609b9e31b39aabf0e9ea90f3f88eb97fd1c907c384d5b786235c1d5ac98',
    '2337b411ad7041c3c9d35babf2dc096aad89ded2c640672bafbe8bf6e58a436f',
    'c68a9974dc88b122ead5158e1332c2b05c1cff82c00bcdf4cced18f730fbb391',
)
BADGE_GROUPED_324 = (
    *BADGE_RAIL_324[:3],
    'bd0741dfdd6d05cf9a59508a4c9175cc29ce2c318ca8c5ad867e5a8ccc54541e',
    '3c85446fdee9538a123bed8c321d94a7b7b6c9bbe07f916b7ccbc20d2a569d41',
)
WORKTREE_FILE_324 = 'WorktreeList-C1WVeL5N.js'
BADGE_RELEASE_324 = (
    *BADGE_RAIL_324[:3],
    '48e1ebd20a7026451947f8c68302f2514a061ef0409e4fdd475276cceda5ec95',
    '6b9c6585f7677de41425ebe3b14cb6494d06360f0b648cbeb91a90efded87631',
)
# Previous, equal-length installations are valid inputs only. Neither these
# hashes nor the optional Bot provider authorize a startup write.
LEGACY_RAIL = frozenset((
    '104c6294338dcdd469047d95e6e1317709ca621b7ac503d3d66eff389c7b6dd3',
    'e88a37283d67c3fd0bc160b0e095add6aec933279c11dbc57b894f1746a1e0ff',
    '4754b63ec01dff4d4f1194fb298af97bd155cc405ee47b39fd234540273f9293',
    '4e95ff407b88b4717a2e47e9ec594156fba3f4ed269d8bb74a7e2e73406dfc64',
    '714cb3a38a38e31c11d2706142df0bc76cac39c4fc7e16c31b621e59ecb8d41d',
    '93fd32bd7cf5f0569ff2bc81a2eae0d8ec6a0b124e1815a3aac0f270ef438f0d',
    '312bfc46b42338e9904b04afd6c445f565ee71770416aa5cc9667b11cccd5366',
    'ff2e43b1f2fbd246268ea1852986a1152da022e0406f03715ca9a6bb1b993440',
    '3a49726db701aadca3d4fed88b67fcf51c9467c4951d2f2caabf383c2476b1d7',
    '95d8ce5b42f322a09b2650813afbd779e4a32ba898f9c707ef8d5171f9826b1e',
    'f231150e05447b40c9aab12ea6cc2064a49e9300bb15c3cbbaeb83696246cac3',
    'aa42fdf3d2b1399b34c05bf7148be72e6c458df3635afc277641470a53aad0f0',
    'c4121ed785213da88f56461832dadeb8bf03093ee9534e4dfb1f7c530cbf1f3b',
    'd09698abb7becd3c7f0fa8a01442347fb46308d60286596055e6793f956c5f9d',
    'b9f9dfc86a15615a7083d5c2de8dc4cf6b0ede87b6e46f4936902444c7f9af71',
    'df6c7d0fec3243b033b34632cf475bd8780660b8c7c38f63115e7938a8951529',
    'bb67f5c1f377519851c212541502774aceea329de068bb2aa8363a4fab9c81c0',
))
LEGACY_BADGE_324 = '00ab9dce1c7d681327104baf89a051aaa13481783bea4e7d4388b9e0d14f3984'
class Incompatible(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Incompatible(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def single(pattern, text, label):
    matches = list(re.finditer(pattern, text))
    require(len(matches) == 1, label + '结构不唯一或已变更')
    return matches[0]


def marked(text):
    return START + text + END

def inject(source, payload):
    """Match the two overflow variants, their common parent and the native tile."""
    require('mission-board:' not in source and ENTRY not in source and
            'useLocalMissionBoardRail' not in source, '检测到未知看板修改')
    anchor = single(r'appRail\.navigationLabel', source, '主活动栏').start()
    begin = source.rfind('function ', 0, anchor)
    end = source.find('}function ', anchor)
    require(0 <= begin < anchor < end and end - begin < 35000, '活动栏函数边界变化')
    rail = source[begin:end]
    require('appRail.toolsLabel' in rail and 'role:\x60toolbar\x60' in rail and
            '"aria-orientation":\x60vertical\x60' in rail and 'data-app-rail-item' in rail,
            '竖排活动栏不兼容')

    # Bind the current bundle's generated identifiers rather than assuming
    # minified variable names survive the next release.
    react = single(r'(' + IDENT + r')\.useState\(null\),'+IDENT+r';', rail, '活动栏状态')[1]
    require(react + '.useLayoutEffect(' in rail, 'React 生命周期不兼容')
    top = single(r'(' + IDENT + r')\.jsxs\(\x60div\x60,\{className:\x60flex flex-col items-center gap-3\.5\x60,children:\[(' +
                 IDENT + '),(' + IDENT + '),(' + IDENT + '),(' + IDENT + r')\]\}\)', rail, '顶部按钮组')
    jsx, home, activity, tiles, last = top.groups()
    js = re.escape(jsx)
    tile = single(re.escape(tiles) + '=' + IDENT + r'\.map\(' + IDENT + '=>' + js +
                  r'\.jsx\((' + IDENT + r'),\{tooltip:[^,]+,children:' + js +
                  r'\.jsx\((' + IDENT + r'),\{itemId:', rail, '原生工具提示及按钮')
    tooltip, button = tile.groups()
    require(home + '=' + jsx + '.jsx(' + tooltip + ',{tooltip:' in rail and
            activity + '=' in rail and 'itemId:\x60workspaces\x60' in rail,
            '工作区或活动入口结构已变更')
    variants = single(re.escape(last) + '='+IDENT+r'\.more\?' + js +
                      r'\.jsx\((' + IDENT + r'),\{tabStop:' + IDENT +
                      r'===\x60more\x60,customizeRows:[^;]{1,600}?\):' + js +
                      r'\.jsx\((' + IDENT + r'),\{rows:' + IDENT +
                      r',tabStop:' + IDENT + r'===\x60customize\x60\}\)', rail, '更多与自定义菜单')
    for name, kind in zip(variants.groups(), ['more','customize']):
        fn = single(r'function ' + re.escape(name) + r'\(',source,kind).start()
        body = source[fn:source.index('}function ',fn)]
        require(jsx+'.jsx('+button+',{ref:' in body and 'itemId:\x60'+kind+'\x60' in body,
                '菜单按钮关联已变更')
    budget = single(r',(' + IDENT + ')=' + IDENT + r'\((' + IDENT +
                    r')\.length,Math\.max\(0,' + IDENT + '-' + IDENT + r'\)\),' +
                    IDENT + r'=\2\.slice\(0,\1\.shownDestinations\)', rail, '按钮高度预算')
    notice = single(r'(' + IDENT + r')\.error\(' + IDENT +
                    r'\(\x60auto\.App\.pluginCommandFailed\x60', source, '命令反馈')[1]
    require('window.api.plugins.invokeCommand({pluginKey:' in source and
            'data-app-rail-item' in source and 'appRail.more' in source,
            '插件命令接口已变更')
    require(budget.start() < top.start(), '高度预算计算顺序已变更')
    args = ','.join([react,jsx,button,tooltip,'message=>'+notice+'.error(message)'])
    # The map above produces a fresh array, part of the memoized group's inputs.
    require(re.search(r'!=='+re.escape(tiles)+r'\|\|[^?]{1,50}!=='+re.escape(last)+r'\?',rail),
            '顶部按钮组缓存条件已变更')
    edits = [
        (budget.start(), ','+ENTRY+'=useLocalMissionBoardRail('+args+')'),
        (budget.start()+budget[0].index(')),'), '-('+ENTRY+'?1:0)'),
        (top.end(5), ','+ENTRY)
    ]
    for offset, addition in reversed(edits):
        rail = rail[:offset]+marked(addition)+rail[offset:]
    return source[:begin]+rail+source[end:]+marked('\n'+payload+'\n')


def dependency_table(line):
    """Accept only the exact flat array emitted by Vite. No JS evaluation."""
    require(line.startswith(DEPS) and line.endswith(DEPS_END), '依赖表结构已变化')
    value = line[len(DEPS):-len(DEPS_END)]
    if value.startswith((DRAWER_PREFIX,COMPACT_PREFIX,HASH_PREFIX)) and value.endswith(DRAWER_SUFFIX):
        prefix,table=next((p,d) for p,d in [(HASH_PREFIX,HASH_DECODE),(COMPACT_PREFIX,DRAWER_DECODE),
                                            (DRAWER_PREFIX,DRAWER_TABLE)] if value.startswith(p))
        encoded=json.loads(value[len(prefix):-len(DRAWER_SUFFIX)])
        require(isinstance(encoded,str),'drawer table')
        if prefix==HASH_PREFIX:
            encoded=re.sub(HASH_TAIL,r'\1|',encoded)
        names=encoded.translate(table)
        paths=['./'+name+('' if name.endswith('.css') else '.js') for name in names.split('|')]
    elif value.endswith((PACKED_END,MIXED_END)):
        suffix = MIXED_END if value.endswith(MIXED_END) else PACKED_END
        encoded = value[:-len(suffix)]
        expansion,words = next(((tail,words) for tail,words in
                                ((EXPAND,WORDS),(PICKER_EXPAND,PICKER_WORDS),(LEGACY_EXPAND,LEGACY_WORDS))
                                if encoded.endswith(tail)), ('',()))
        names = json.loads(encoded.removesuffix(expansion))
        require(isinstance(names,str), '压缩依赖表类型异常')
        for token,word in words:
            names = names.replace(token,word)
        paths = ['./'+name+('.js' if suffix==MIXED_END and not name.endswith('.css') else '')
                 for name in names.split('|')]
    else:
        paths = json.loads(value)
    require(isinstance(paths,list) and paths and
            all(isinstance(p,str) and p.startswith('./') and NAME.fullmatch(p[2:]) for p in paths),
            '依赖路径结构已变化')
    return paths


def archive_renderer(archive):
    with archive.open('rb') as handle:
        header = handle.read(16)
        require(len(header)==16, 'ASAR 头缺失')
        size,block,payload,length = struct.unpack('<4I',header)
        require(size==4 and block==payload+4 and 0<=payload-length-4<=3 and
                0<length<=32*1024*1024, 'ASAR 头格式异常')
        require(8+block<=archive.stat().st_size, 'ASAR 数据区越界')
        raw = handle.read(length)
        require(len(raw)==length, 'ASAR 头不完整')
        return json.loads(raw)['files']['out']['files']['renderer']['files']


def verify_entry(entry,data,allow_grouping=False):
    require(entry.get('unpacked') is True and 'link' not in entry and 'offset' not in entry and
            entry.get('size')==len(data), 'ASAR 记录长度或资源类型不匹配')
    manifest = entry.get('integrity',{})
    require(manifest.get('algorithm')=='SHA256', 'ASAR 摘要格式不支持')
    # Recognize the existing single-byte host grouping preference only.
    # Use the factory bytes only to check the signature on an isolated copy.
    if allow_grouping and data.count(b'preferProjectGrouping:!1')==1 and sha(data)!=manifest.get('hash'):
        data = data.replace(b'preferProjectGrouping:!1',b'preferProjectGrouping:!0')
    require(sha(data)==manifest.get('hash'), '与 ASAR 原始资源不符，拒绝覆盖')
    return data


def identity(path):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, '资源不是独立的常规文件')
    return (st.st_dev,st.st_ino,st.st_mtime_ns,st.st_size,st.st_mode,st.st_ctime_ns)


LEGACY_RAIL |= {
    BADGE_RAIL_324[-1], BADGE_GROUPED_324[-1],
    '0a29ad6ee5f18fbe18885813927c84c1e380ecee7e7b5e662370203b368b1418',
    '088e0c64a7f4e39b0d2d92d496d3c32d48db48b18de16b10cb1e0590466a16dc',
    '4b9fd5f5117bb1e44ab6a01f8c46381fea89fa7e7eb50c4d6dcee3a0e1d2cb43',
    '59d1ecc84679c81961e90867559da47995eee2358ce69d24960dc49f9e2073a9',
}


class Entry(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.scripts = []
        self.feed(html.decode())
        require(len(self.scripts)==1 and self.scripts[0], 'needs-diagnostic: module entry')
        self.path = self.scripts[0]

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        if tag == 'script' and attr.get('type') == 'module':
            self.scripts.append(attr.get('src'))


def unpack(raw):
    text = raw.decode()
    clean, count = BLOCK.subn('', text)
    require(count in (0,4) and count == text.count(START) == text.count(END)
            and text.count('mission-board:') == count*2, 'corrupted-or-third-party: markers')
    first, rest = clean.split('\n',1)
    paths = dependency_table(first)
    base = (DEPS+json.dumps(paths,separators=(',',':'))+DEPS_END+'\n'+rest).encode()
    require(len(base)==len(raw) and (count or base==raw), 'corrupted-or-third-party: size')
    return base, paths


def encode(paths, mixed, compact=False):
    if mixed:
        require(not any(p.endswith('.css.js') for p in paths), 'ambiguous MIXED_END')
    names = '|'.join(p[2:].removesuffix('.js') if mixed else p[2:] for p in paths)
    if compact:
        for token,word in WORDS:
            names = names.replace(word,token)
    line = DEPS+json.dumps(names)+(EXPAND if compact else '')+(MIXED_END if mixed else PACKED_END)+DEPS_END
    require(dependency_table(line)==paths, 'dependency roundtrip')
    return line


def encode_drawer(paths):
    require(all(NAME.fullmatch(p[2:]) and not p.endswith('.css.js') for p in paths),'drawer table')
    words=sorted(DRAWER_WORDS.split('|'),key=len,reverse=True)
    def compress(name):
        for word in words:
            name=name.replace(word,DRAWER_ENCODE[word])
        return name
    parts=[]
    for path in paths:
        name=path[2:].removesuffix('.js')
        if path.endswith('.js') and re.search(r'-[BCD][A-Za-z0-9_-]{7}$',name):
            parts.append(compress(name[:-8])+HASH_MARKS[name[-8]]+name[-7:])
        else:
            parts.append(compress(name)+'|')
    names=''.join(parts).removesuffix('|')
    line=DEPS+HASH_PREFIX+json.dumps(names,ensure_ascii=False)+DRAWER_SUFFIX+DEPS_END
    require(dependency_table(line)==paths,'drawer dependency roundtrip')
    return line


def pad(candidate, size):
    delta = size-len(candidate.encode())
    require(delta>=0 and candidate.endswith(END), 'byte budget')
    return (candidate[:-len(END)]+' '*delta+END).encode()


def companion(raw, entry, name):
    if name==BADGE_FILE_324 and sha(raw) in (BADGE_RELEASE_324[-1],LEGACY_BADGE_324):
        first, body = raw.decode().split('\n',1)
        require(first.startswith(DEPS) and first.endswith(BADGE_END+DEPS_END),'badge format')
        names=json.loads(first[len(DEPS):-len(BADGE_END+DEPS_END)])
        header=DEPS+json.dumps(['./'+n+'.js' for n in names.split('|')],separators=(',',':'))+DEPS_END
        body=body.split(BADGE_MARK)[0].replace('boardCount(e,t[e.id]??0)','t[e.id]??0')
        body=body.replace('if(boardReplies?.length&&n?.othersLast!==t.needsYou?.othersLast)for(let [h,b]of boardReplies)h===e&&i(b);','')
        raw=(header+'\n'+body).encode()
    return verify_entry(entry,raw,name==WORKTREE_FILE_324)


# A conservative scan of Vite's static import/export declarations. Full ESM
# resolution, including every dynamic root, is checked again before install.
STATIC = re.compile(rb'''\b(?:import\s*(?:(?:[\w$*, ]*\{[^{};]*\}|[\w$*, ]+)\s*from\s*)?|export\s*(?:\{[^{};]*\}|\*)\s*from\s*)["'](\.{1,2}/[\w$./-]+\.js)["']''')


class Build:
    def __init__(self, app=APP):
        self.app=app.resolve()
        self.context={}
        self.contents=self.app/'Contents'
        info=plistlib.loads(self.read(self.contents/'Info.plist'))
        self.version=info['CFBundleShortVersionString']
        require(info['CFBundleIdentifier']=='com.stablyai.orca' and
                re.fullmatch(r'\d+\.\d+\.\d+',self.version),'invalid Orca build')
        framework=self.contents/'Frameworks/Electron Framework.framework/Resources/Info.plist'
        try:
            self.electron=plistlib.loads(self.read(framework.resolve()))['CFBundleVersion']
        except (OSError,ValueError,KeyError):
            self.electron=None
        self.archive=self.contents/'Resources/app.asar'
        self.asar=sha(self.read(self.archive))
        self.manifest=archive_renderer(self.archive)
        self.root=self.contents/'Resources/app.asar.unpacked/out/renderer'
        html=self.root/'index.html'
        self.entry=self.resolve(html,Entry(self.checked(html)).path)
        self.checked(self.entry)
        self.target=self.search()
        self.file=self.target.relative_to(self.root).as_posix()
        self.raw=self.read(self.target)
        self.hash=sha(self.raw)
        try:
            self.base,self.paths=unpack(self.raw)
            self.factory=verify_entry(self.meta(self.target),self.base,True)
            if WORKTREE_FILE_324 in self.meta(self.target.parent)['files']:
                path=self.target.with_name(WORKTREE_FILE_324)
                companion(self.read(path), self.meta(path),path.name)
        except (Incompatible,ValueError,TypeError,KeyError,OSError) as exc:
            raise Incompatible('corrupted-or-third-party: '+str(exc)) from exc
        self.check()

    def read(self,path):
        require(path.resolve()==path and path.is_relative_to(self.app),'unsafe resource path')
        self.context.setdefault(path,identity(path))
        return path.read_bytes()

    def check(self, swapped=False):
        require(all(identity(p)==f for p,f in self.context.items() if not swapped or p!=self.target)
                and sha(self.archive.read_bytes())==self.asar,'build changed')

    def meta(self,path):
        entry={'files':self.manifest}
        for key in path.relative_to(self.root).parts:
            entry=entry['files'][key]
            require('link' not in entry,'linked resource')
        return entry

    def checked(self,path):
        return verify_entry(self.meta(path),self.read(path))

    def resolve(self,parent,name):
        require(re.fullmatch(r'\.{1,2}/[\w./$-]+\.js',name),'invalid specifier')
        path=Path(os.path.normpath(parent.parent/name))
        require(path.is_relative_to(self.root) and path.resolve()==path,'unsafe import')
        return path

    def search(self):
        todo=deque([(self.entry,0)])
        seen=set()
        found=[]
        while todo:
            file,depth=todo.popleft()
            if file in seen:
                continue
            require(depth<=6 and len(seen)<512,'needs-diagnostic: BFS limit')
            seen.add(file)
            # Missing unrelated leaves cannot authorize a route. Revert still
            # works when an optional renderer dependency has been removed.
            if file!=self.entry and not file.exists():
                continue
            raw=self.read(file)
            if b'appRail.navigationLabel' in raw and b'appRail.more' in raw:
                found.append(file)
            else:
                # A route through an untrusted importer is never evidence.
                try:
                    verify_entry(self.meta(file),raw)
                except Incompatible:
                    if file==self.entry:
                        raise
                    continue
            for name in STATIC.findall(raw):
                todo.append((self.resolve(file,name.decode()),depth+1))
        require(len(found)==1,'needs-diagnostic: ambiguous rail')
        return found[0]

    def status(self):
        names=[n for n in self.paths if n.startswith('./StatusBar-') and n.endswith('.js')]
        require(len(names)==1 and re.search(rb"""import\(\s*['"`]"""+re.escape(names[0].encode())+rb"""['"`]\s*\)""",self.base),'StatusBar import')
        path=self.resolve(self.target,names[0])
        raw=self.checked(path)
        require(b'"data-plugin-status-bar-group":' in raw and b'onStatusBarChanged' in raw,'StatusBar shape')
        return path

    def runtime_stamp(self):
        # Match buildStamp() in the worker. A release string alone never
        # authenticates an executable, and the same label can be repackaged.
        values=[]
        for name in ('Info.plist','Resources/app.asar','MacOS/Orca',
                     'Frameworks/Electron Framework.framework/Resources/Info.plist',
                     'Frameworks/Electron Framework.framework/Electron Framework','_CodeSignature/CodeResources'):
            path=(self.contents/name).resolve()
            require(path.is_relative_to(self.app),'unsafe host resource')
            self.context.setdefault(path,identity(path))
            st=path.lstat()
            values.append(f'{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}')
        return '/'.join(values)

    def dependency_stamp(self,files):
        require(isinstance(files,list) and files and len(files)<=8192,'dependency list')
        proof=[]
        for name in files:
            require(isinstance(name,str) and re.fullmatch(r'[\w$./-]+\.js',name) and
                    not name.startswith('/') and '..' not in name.split('/'),'dependency path')
            path=self.root/name
            require(path.resolve()==path and path!=self.target,'dependency path')
            st=path.lstat()
            self.context.setdefault(path,identity(path))
            proof.append(f'{name}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}\n')
        return sha(''.join(proof).encode())

    def build(self):
        return dict(orcaVersion=self.version,appAsarHash=self.asar)

    def evidence(self):
        return dict(**self.build(),targetFile=self.file,afterHash=self.hash,userBaseHash=sha(self.base))

    def matches(self,row):
        return bool(row and row.get('verified') is True and
                    all(row.get(k)==v for k,v in self.evidence().items()))

    def classify(self,ledger,candidate=None):
        if self.raw==self.factory:
            return 'factory'
        if self.raw==self.base:
            return 'grouped-base'
        if self.raw==candidate:
            return 'current-candidate'
        if self.hash in LEGACY_RAIL or any(self.matches(row) for row in ledger.get('records',{}).values()):
            return 'recorded-legacy' if candidate is not None else 'recorded-installed'
        return 'unrecognized-reconstructable'
