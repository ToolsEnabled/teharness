"""Synthetic byte streams for terminal key framing."""
import os
import unittest

from tesolo_lens_controls import read_key


class KeyPackets(unittest.TestCase):
    def channel(self):
        reader, writer = os.pipe()
        self.addCleanup(os.close, reader)
        self.addCleanup(os.close, writer)
        return reader, writer

    def test_escape_preserves_the_next_command_or_character(self):
        reader, writer = self.channel()
        for text in ("/help", "漢", "👩‍💻", "x"):
            os.write(writer, b"\x1b" + text.encode())
            self.assertEqual(read_key(reader, 0), "ESC")
            self.assertEqual([read_key(reader, 0) for _ in text], list(text))
            self.assertIsNone(read_key(reader, 0))

    def test_escape_then_navigation_and_existing_shortcuts(self):
        reader, writer = self.channel()
        os.write(writer, b"\x1b\x1b[B\x1bj\x1bE\x1bv\x1bR")
        for key in ("ESC", "DOWN", "ALT_J", "ALT_E", "ALT_V", "ALT_R"):
            self.assertEqual(read_key(reader, 0), key)

    def test_split_navigation_mouse_and_bracketed_paste(self):
        reader, writer = self.channel()
        for prefix, suffix, result in (
            (b"\x1b[20", b"0~", "PASTE"),
            (b"\x1b[2", b"01~", "PASTE_END"),
            (b"\x1b[", b"A", "UP"),
            (b"\x1bO", b"Q", "F2"),
            (b"\x1b[<0;12;", b"9M", "MOUSE,0,12,9"),
        ):
            os.write(writer, prefix)
            self.assertIsNone(read_key(reader, 0))
            self.assertIsNone(read_key(reader, 0))
            os.write(writer, suffix)
            self.assertEqual(read_key(reader, 0), result)
            self.assertIsNone(read_key(reader, 0))

    def test_independent_inputs_and_interrupted_control_sequence(self):
        first, a = self.channel()
        second, b = self.channel()
        os.write(a, b"\x1b[")
        self.assertIsNone(read_key(first, 0))
        os.write(b, b"A")
        self.assertEqual(read_key(second, 0), "A")
        os.write(a, b"C")
        self.assertEqual(read_key(first, 0), "RIGHT")
        os.write(a, b"\x1b[2\x03")
        self.assertEqual(read_key(first, 0), "ESC_SEQ")
        self.assertEqual(read_key(first, 0), "CTRL_C")


if __name__ == "__main__":
    unittest.main()
