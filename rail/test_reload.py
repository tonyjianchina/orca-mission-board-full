import unittest
from unittest.mock import Mock

from reload_window import Menu, reload_window


class Reload(unittest.TestCase):
    def setUp(self):
        self.menu = Mock(spec=Menu)
        self.menu.trusted = Mock(return_value=True)
        self.menu.focused.return_value = (1, 2)
        self.menu.equal = lambda a, b: a == b
        self.menu.items.return_value = [3]
        self.menu.press.return_value = True

    def test_only_view_reload(self):
        menu = self.menu
        menu.attr.return_value = 'bar'
        menu.children.side_effect = {
            'bar': ['查看', '其他'], '查看': ['menu'], 'menu': ['重新加载', '强制重新加载']
        }.__getitem__
        menu.title.side_effect = str
        self.assertEqual(Menu.items(menu, 1), ['重新加载'])
        self.assertEqual(reload_window(menu, lambda: True), 'requested')
        menu.press.assert_called_once_with(3)

    def test_focus_change_or_cancel(self):
        self.assertEqual(reload_window(self.menu, lambda: False), 'cancelled')
        self.menu.focused.side_effect = [(1, 2), (1, 4)]
        self.assertEqual(reload_window(self.menu, lambda: True), 'cancelled')
        self.menu.press.assert_not_called()

    def test_missing_permission_or_ambiguous_menu(self):
        self.menu.trusted.return_value = False
        self.assertEqual(reload_window(self.menu, lambda: True), 'permission')
        self.menu.focused.assert_not_called()
        self.menu.trusted.return_value = True
        for matches in ([], [2, 3]):
            self.menu.items.return_value = matches
            self.assertEqual(reload_window(self.menu, lambda: True), 'unavailable')
        self.menu.press.assert_not_called()
