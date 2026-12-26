"""Vendor adapter registry for the TEGPU business layer.

A vendor adapter translates business-layer GPU catalog entries into real (or
simulated) compute allocations and reports their lifecycle. The business server
never talks to a GPU cloud directly — it only talks to adapters.
"""


class VendorError(Exception):
    """Base class for vendor adapter failures."""


class ProvisionError(VendorError):
    """Raised when provisioning an instance fails."""


def get_vendor(name: str, cfg: dict):
    """Instantiate the vendor adapter named `name` with config `cfg`."""
    if name == "colab":
        from .colab import ColabVendor

        return ColabVendor(cfg)
    if name == "sim":
        from .simulator import SimVendor

        return SimVendor(cfg)
    raise VendorError(f"Unknown vendor: {name!r} (available: colab, sim)")
