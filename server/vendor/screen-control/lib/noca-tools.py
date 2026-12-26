import base64
import io
import json
import sys
import tempfile
import uuid

sys.path.insert(0, sys.prefix)
try:
    from PIL import Image
    from computer_controller.contracts.scalars import MouseButton
    from computer_controller.contracts.scheduler import PhysicalInputAcquire
    from computer_controller.core.physical_input import physical_input_authority, resolve_desktop_resource_key
    from computer_controller.platforms.linux.x11 import X11VisualNative
    from computer_controller.services import input_controller as noca
except ImportError:
    Image = MouseButton = PhysicalInputAcquire = None
    physical_input_authority = resolve_desktop_resource_key = None
    X11VisualNative = noca = None


def screenshot(maxSide=1280):
    display = X11VisualNative()
    try:
        frame = display.capture(absolute_deadline_monotonic_ns=sys.maxsize, media_type="image/png")
    finally:
        display.close()
    preview = Image.open(io.BytesIO(frame.image_bytes))
    width, height = preview.size
    preview.thumbnail((maxSide, maxSide))
    encoded = io.BytesIO()
    preview.save(encoded, format="PNG")
    with tempfile.NamedTemporaryFile(prefix="screen-noca-", suffix=".png", delete=False) as image:
        image.write(frame.image_bytes)
    return dict(path=image.name, screen=dict(width=width, height=height),
                image=dict(width=preview.width, height=preview.height), scale=preview.width / width,
                png=base64.b64encode(encoded.getvalue()).decode("ascii"))


def perform(action, args):
    if action == "screenshot":
        return screenshot(**args)
    operations = {
        "move_pointer": noca.execute_move, "click": noca.execute_click,
        "drag": noca.execute_drag, "scroll": noca.execute_scroll,
        "type_text": noca.execute_type_text, "press_key": noca.execute_key_press,
        "hotkey": noca.execute_hotkey, "hold_key": noca.execute_hold_key,
    }
    if "button" in args:
        args["button"] = MouseButton(args["button"])
    if action == "drag":
        args.setdefault("duration_seconds", 0.8)
    if action == "scroll":
        args.setdefault("delta_x", 0)
        args.setdefault("delta_y", 0)
    request = PhysicalInputAcquire(contract_version=1, lease_id=uuid.uuid4().hex,
        owner_id="screen-control", desktop_resource_key=resolve_desktop_resource_key(),
        absolute_deadline_monotonic_ns=sys.maxsize)
    with physical_input_authority.acquire(request) as session:
        operations[action](session=session, required_backend="xlib_xtest", **args)
    return {}


if __name__ == "__main__":
    action = sys.argv[1]
    try:
        print(json.dumps(dict(ok=True, action=action, **perform(action, json.load(sys.stdin)))))
    except Exception as exc:
        print(json.dumps({"error": "NOCA " + action + " failed (" + type(exc).__name__ + ")."}))
