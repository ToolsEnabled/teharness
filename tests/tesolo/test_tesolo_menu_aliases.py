"""Menu aliases in the native private window. No live calls or editor launches."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import tesolo_native as n


class MenuAliases(unittest.TestCase):
    def app(self,window=None):
        args=n.parser().parse_args(["--ephemeral","--tools","off"])
        args.window=window
        with patch.object(n.runtime,"allocation_key",return_value="fixture"),patch.object(n.LiveSession,"start"):
            app=n.App(args)
        self.addCleanup(app.controls.close)
        self.addCleanup(lambda:app.lens and app.lens.close())
        return app

    def test_inspect_without_prompt_uses_the_live_view(self):
        app=self.app()
        self.assertIn("/jlens inspect",app.commands)
        with patch.object(app,"inspector") as view,patch.object(n,"live_operation") as operation:
            for command in ("/jlens inspect","/lens inspect","/j INSPECT"):
                app.command(command)
                view.assert_called_once_with("live")
                view.reset_mock()
            operation.assert_not_called()
            app.command("/jlens inspect sample text")
            operation.assert_called_once_with("inspect sample text")
            view.assert_not_called()

    def test_preset_visible_for_bound_windows_only(self):
        free=self.app()
        self.assertNotIn("/preset",free.commands)
        for target in ("desktop","example"):
            app=self.app(SimpleNamespace(target=target,allocation="fixture"))
            app.text="/pre"
            self.assertEqual(app.menu_items(),["/preset"])
            self.assertIn("model settings",app.controls.descriptions["/preset"])
            app.text="/preset "
            self.assertIn("/preset list",app.menu_items())
            with patch.object(app,"preset_command") as open_editor:
                app.command("/preset list")
                open_editor.assert_called_once_with("list")
            self.assertEqual("/preset --engine " in app.commands,target=="desktop")
