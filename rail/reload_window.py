"""One user-requested Orca View > Reload. Never focus a window or send keys."""
import ctypes as c
import sys

# Localized menu titles in the desktop build. Only the ordinary reload item
# directly under View is eligible, never Force Reload or a browser control.
RELOAD = {
    '查看': '重新加载', '檢視': '重新載入', 'View': 'Reload',
    'Ansicht': 'Neu laden', 'Vista': 'Recargar', 'Affichage': 'Recharger',
    '表示': 'リロード', '보기': '새로고침', 'Exibir': 'Recarregar',
    'Вид': 'Перезагрузить', 'Görünüm': 'Yenile',
}
ORCA = b'/Applications/Orca.app/Contents/MacOS/Orca'
UTF8 = 0x08000100


class Menu:
    """Short-lived process. Keep copied CF objects alive through the confirmation."""
    def __init__(self):
        services = c.CDLL('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
        core = c.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        proc = c.CDLL('/usr/lib/libproc.dylib')
        ref = c.c_void_p

        def bind(fn, result, *args):
            fn.restype, fn.argtypes = result, args
            return fn

        self.trusted = bind(services.AXIsProcessTrusted, c.c_bool)
        self.system = bind(services.AXUIElementCreateSystemWide, ref)
        self.copy = bind(services.AXUIElementCopyAttributeValue, c.c_int, ref, ref, c.POINTER(ref))
        self.pid = bind(services.AXUIElementGetPid, c.c_int, ref, c.POINTER(c.c_int))
        self.path = bind(proc.proc_pidpath, c.c_int, c.c_int, ref, c.c_uint)
        self.perform = bind(services.AXUIElementPerformAction, c.c_int, ref, ref)
        self.string = bind(core.CFStringCreateWithCString, ref, ref, c.c_char_p, c.c_uint)
        self.text = bind(core.CFStringGetCString, c.c_bool, ref, ref, c.c_long, c.c_uint)
        self.count = bind(core.CFArrayGetCount, c.c_long, ref)
        self.at = bind(core.CFArrayGetValueAtIndex, ref, ref, c.c_long)
        self.equal = bind(core.CFEqual, c.c_bool, ref, ref)
        self.boolean = bind(core.CFBooleanGetValue, c.c_bool, ref)

    def attr(self, element, name):
        value = c.c_void_p()
        if self.copy(element, self.string(None, name, UTF8), c.byref(value)) or not value:
            raise RuntimeError('Missing accessibility attribute')
        return value.value

    def children(self, element):
        array = self.attr(element, b'AXChildren')
        return [self.at(array, i) for i in range(self.count(array))]

    def title(self, element):
        buf = c.create_string_buffer(256)
        try:
            title = self.attr(element, b'AXTitle')
        except RuntimeError:  # Separators have no title.
            return ''
        if not self.text(title, buf, len(buf), UTF8):
            return ''
        return buf.value.decode()

    def focused(self):
        app = self.attr(self.system(), b'AXFocusedApplication')
        pid = c.c_int()
        path = c.create_string_buffer(4096)
        if self.pid(app, c.byref(pid)) or self.path(pid, path, len(path)) <= 0 or path.value != ORCA:
            return None, None
        return app, self.attr(app, b'AXFocusedWindow')

    def items(self, app):
        targets = []
        for entry in self.children(self.attr(app, b'AXMenuBar')):
            label = RELOAD.get(self.title(entry))
            if label:
                for menu in self.children(entry):
                    targets.extend(item for item in self.children(menu) if self.title(item) == label)
        return targets

    def press(self, item):
        return self.boolean(self.attr(item, b'AXEnabled')) and not self.perform(
            item, self.string(None, b'AXPress', UTF8))


def reload_window(menu, confirm):
    if not menu.trusted():
        return 'permission'
    app, window = menu.focused()
    if not app:
        return 'cancelled'
    items = menu.items(app)
    if len(items) != 1:
        return 'unavailable'
    if not confirm():
        return 'cancelled'
    current, focused = menu.focused()
    if not current or not menu.equal(app, current) or not menu.equal(window, focused):
        return 'cancelled'
    return 'requested' if menu.press(items[0]) else 'unavailable'


def confirm_panel():
    print('ready', flush=True)
    return sys.stdin.readline() == 'reload\n'


if __name__ == '__main__':
    try:
        print(reload_window(Menu(), confirm_panel), flush=True)
    except (OSError, RuntimeError, UnicodeError):
        print('unavailable', flush=True)
