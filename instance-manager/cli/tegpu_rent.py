#!/usr/bin/env python3
"""ToolsEnabled GPU Rentals (Instance Manager). Rent a GPU directly via Nebius or Vast.ai Secure Cloud.

Pick a GPU and a model here or start with a setup from the website.
All requests use the CLI/API on this computer. Read-only until explicit confirmation.
"""

import argparse
import asyncio
import base64
import gzip
import hashlib
import http.client
import ipaddress
import json
import math
import os
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import NamedTuple

# The standalone download embeds the reviewed provider functions here.
if __package__:
    from . import tegpu_nebius as provider
else:
    import tegpu_nebius as provider


HOST_SOURCE = Path(__file__).with_name("tegpu_host.py").read_text(encoding="utf8")


def _sibling_source(name):
    try:
        return Path(__file__).with_name(name).read_text(encoding="utf8")
    except OSError:
        return ""


V3_BOOT_SOURCE = ""
teq_source = None
SETUP_B64 = ""
ROOT = Path.home() / ".local" / "state" / "tegpu" / "rentals"
# In recommendation order for ToolsEnabled workflows. No automatic selection.
# Entries pair a fixed release with a task, not a synthetic benchmark score.
CATALOG = (
    ("qwen4:35b-a3b", "Qwen 4", "35B", 37, "Everyday agents"),
    ("qwen3.8-flash-next:125b-a6b-q4_K_M", "Qwen 3.8 Flash-Next", "125B", 120.1, "Long tasks · H200"),
    ("qwen3.8:27b", "Qwen 3.8", "27B", 17.7, "Smaller download"),
    ("Nanbeige/Nanbeige4.3-33B", "Nanbeige 4.3", "33B", 66.3, "Terminal tasks · H200"),
    ("unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ3_XXS", "DeepSeek V4.1 Flash 1214", "3-bit", 394.7, "Agents & code · B300"),
    ("unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ2_XXS", "DeepSeek V4.1 Flash 1214", "2-bit", 300.5, "Agents & code · 80G+/B200"),
    ("unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_M", "DeepSeek V4.1 Flash 1214", "1-bit M", 250.4, "Agents & code · 80G+/H200"),
    ("unsloth/DeepSeek-V4.1-Flash-1214-GGUF:UD-IQ1_S", "DeepSeek V4.1 Flash 1214", "1-bit S", 233.0, "Compact 1-bit · 80G+/H200"),
    ("nvidia/GLM-5.3-Flash-NVFP4", "GLM 5.3 Flash", "NVFP4", 204.5, "Native FP4 · B300"),
    ("unsloth/GLM-5.3-Flash-GGUF:UD-IQ4_XS", "GLM 5.3 Flash", "4-bit", 156.8, "Multimodal & code · B200"),
)
MODELS = tuple(entry[0] for entry in CATALOG)
FLASH = MODELS[1]
NANBEIGE = MODELS[3]
DS41_IQ3 = MODELS[4]
DS41_IQ2 = MODELS[5]
DS41_IQ1_M = MODELS[6]
DS41_IQ1_S = MODELS[7]
GLM53_NVFP4 = MODELS[8]
GLM53_IQ4 = MODELS[9]
# SHA-256 of the complete manifest, SHA-256 and bytes of its GGUF weight layer.
PINS = {'qwen4:35b-a3b': ['2590105c1e3ff8b0af8a47323af2ad954b1d4d547ff93b56ec765f9967d397cd',
                   'daea797ee6a0390bb39e5326cc8655400d2adaff038a9ef663991723546af1f5',
                   36078191648],
 'qwen3.8-flash-next:125b-a6b-q4_K_M': ['f79436a1cc83fd1a9b7752cf62247a2e7ad9fd7775c67230da4254fcc1d07f01',
                                        '89059c880c2f000b24520919d4ba2edd2a8101327c7f8ab33b2280e01addda75',
                                        119150722112],
 'qwen3.8:27b': ['aaee06c39dcf2437cde036998d960e1fc1494b8191be7cc9657d01e509097813',
                 'f5f1dd8920d417aac2718b0bda3403da274301efdd6760b4f0f4b864ff2ad57d',
                 16810714464]}
NATIVE_REVISION = "df919e1e2cf077a22204c78b6c826bf3db18bc08"
NATIVE_FILES = {'added_tokens.json': ['9e3b127a27647df2c353cc1e5500826f7cdbe8bd15a458e368bba8422e9719cf', 174],
 'config.json': ['29e79eca831543bcfe3ed87c1f268d69ae346a0cd680ca48a11e01664f8fa87b', 883],
 'generation_config.json': ['fa8b09c0d2ab1db7a2736a780586df21b1602f8e02e29fa9feee325bb57d18ee', 164],
 'model-00001-of-00014.safetensors': ['a70e695f1a8c9686158e791829e603833840e7a8ce7ece884eff6aeca561f9b2',
                                      4051757592],
 'model-00002-of-00014.safetensors': ['36599c909e677a50cffd7715376a2e6eeb40097296e2bb1103cd6316ffe8af52',
                                      4961951064],
 'model-00003-of-00014.safetensors': ['228267c30873849f69149f09faf35f9e956bf5a50ddd0820ee33b5cd326eb66d',
                                      4947270864],
 'model-00004-of-00014.safetensors': ['e5654a03d7e9bfddfee1b8b051864d5b61a3f1aae282c1c5deed2117a9a8f94e',
                                      4873856544],
 'model-00005-of-00014.safetensors': ['055ef50375b8ce6342d5beaf971f59c67fbb1f358047511c0781564b7fcaf541',
                                      4690428272],
 'model-00006-of-00014.safetensors': ['5d0fb320fd4161bb901f7869f67d2e3459a2c2699040818b6349c6021bfe3ddb',
                                      4793130400],
 'model-00007-of-00014.safetensors': ['8b2203d94427d8b5e64805ccec17c14b1ca3f12baffb542ed396424e03c474df',
                                      4727128376],
 'model-00008-of-00014.safetensors': ['4e7b957640e52ee183ebe0f8f1f23d65c94075dd0aff0b22176e3f44abb3102b',
                                      4998767864],
 'model-00009-of-00014.safetensors': ['5e90fe70ad8f88bf5ccd9ca3a3f38b384960689d26a05f45d1b135afba6a749e',
                                      4954597256],
 'model-00010-of-00014.safetensors': ['19bb937ef55014945b7ac20b0b0ca039c75756679da28b6bc949bf6cdfd92b1e',
                                      4793131024],
 'model-00011-of-00014.safetensors': ['09909f3730fe888a83518c88e67b44d6d1aa45a2ffd411ddefe767f510e6e72f',
                                      4895919880],
 'model-00012-of-00014.safetensors': ['2cdb2749eb589bf5e89290d457609d0461169e115bfa9549b0755f5b48dd716c',
                                      4727056152],
 'model-00013-of-00014.safetensors': ['a1babb6d7bef3d4a31f071e590ec58fc96ac084584b8d55f632d9a44b2647df5',
                                      4984073248],
 'model-00014-of-00014.safetensors': ['b23adaf4c6e6d62e7e93a76bdcb55dbd5a47f6870a5713200e6627b6b291ebdc',
                                      3838940632],
 'model.safetensors.index.json': ['410264db09a3d6b1637b9ecb8b26e64491667ad54a1a412ff829446f43440426',
                                  38810],
 'special_tokens_map.json': ['b718fce2b7a8940ffeddc1e67f3b092cc0d13ac885c63a021528786f8c4cf6c0', 623],
 'tokenizer.json': ['1d858a0fc007f22af6ae18bfa1ae52d30e398aa9cd1ea06e7777176869346a3f', 18450979],
 'tokenizer_config.json': ['91f4aec9f1fafb9924659bc3d843130bd3b092418327f31a998156aa07aa44b7', 11033]}
NATIVE_IMAGE = "vllm/vllm-openai@sha256:626d4b152473e627bf5e90e91e4e37a654e9e3701c27926e89acec55a6cc3c56"
LLAMACPP_IMAGE = "ghcr.io/ggml-org/llama.cpp@sha256:975f38f9d9eebbd53c0c0eeb76f9c1589683ac2bc659173836c79fcd0c5b0f10"
GLM53_NVFP4_REVISION = "1d00738646cbb0c6d0a9eb403dac5f366f1473a7"
GLM53_NVFP4_FILES = {
    'chat_template.jinja': ['34d5ee66b12fa6446cdae131c352b8f68cd85369e0e6fda115583805fada3891', 10644],
    'config.json': ['41db2811023b40ba4c8f8bbba88bce7dff377af51ecd18b32469a2a07064ebaf', 16770],
    'generation_config.json': ['a07de3408f578c6a7ca8a1646aa91a41df55d539349fda15fb8b611eb007e9b7', 215],
    'hf_quant_config.json': ['1bc0d89651f089d467443754dd877b7783043166f816b58bd69a563aea5ebbb6', 8076],
    'model-00001-of-00033.safetensors': ['b8538a556c989c428b3692cf0b32c09b8086e7abf4e0fabb3edf1c37d75a606d', 8945680672],
    'model-00002-of-00033.safetensors': ['b21b7e2c07e1a78e560cd6b0b01a4f363db44f19442e63b55f739c72f2c23674', 8945659984],
    'model-00003-of-00033.safetensors': ['b9594808e44e55e70e9d9aed4cfc9cc8e40ec46a152b673bfe5d66920a9ad949', 8945740832],
    'model-00004-of-00033.safetensors': ['f4bed2da4bd9585f79ffd52ba2f05742d98ce5ecd421a9796bd7a9f4f6fc1113', 5985863344],
    'model-00005-of-00033.safetensors': ['a0409f8a7e419b96888d5e117fd93ceda0a8592125c43f870e964b424af444ef', 5985909512],
    'model-00006-of-00033.safetensors': ['73213dc512cb2073a910c8deaafb590f8a7fee48bcebfa4b0481a9eb453f8e96', 5915365348],
    'model-00007-of-00033.safetensors': ['24c0c2c6abc2fe7625f7d58d0c8f47abd22d7fb538daa79fe10f32282e1694cf', 5915359164],
    'model-00008-of-00033.safetensors': ['5afc0f5556e388f095bdd2f0a69186fc6a22b86fef4c2d00c0055816028800fa', 5915364940],
    'model-00009-of-00033.safetensors': ['467a7ec16571f124d74df852164a6f5d30aed9c986d75ec82cfdd214df7f56fa', 5915358948],
    'model-00010-of-00033.safetensors': ['e7abbf0ae37201bb2e7346b84ac1ed20043142c31f0b1fb45cda037d56f174e5', 5915358644],
    'model-00011-of-00033.safetensors': ['ad3778752586b99a6a98563cf67c410b3acb95321e91ff904c9f0c9860c68645', 5915358468],
    'model-00012-of-00033.safetensors': ['270b4817a8eb8c9ef90caa6380548321c7ba9e6e6aaf22d45584b32ffd6f9544', 5915083008],
    'model-00013-of-00033.safetensors': ['531a123951394c36958368da9c46bd8e835b75fed4c547809062bc6afa0ea2df', 5915639920],
    'model-00014-of-00033.safetensors': ['d76b572a24f78ec0ccd9e45f1e105727c47a69bb0e715d94ee4cc2be0da2fa81', 5915084432],
    'model-00015-of-00033.safetensors': ['a096e70e6c32dcc36f8a424731957b348832d90001a2f962efd5bf35afb15ad1', 5915643224],
    'model-00016-of-00033.safetensors': ['a90c0c77e9d3d78ebb121a03884a591ed89b5f7483d64a5e5794741cf22a306c', 5915084544],
    'model-00017-of-00033.safetensors': ['f7a4a97be2cfdb738c4d7d44b57a16efd57c9dae191a1f883d9f7dc0d468b140', 5915654032],
    'model-00018-of-00033.safetensors': ['528c59461988e3584ad44333cc1b448e16db5331154a5399e1d2f354e5593e8a', 5915084536],
    'model-00019-of-00033.safetensors': ['c220a5b7719ed94cfce1c8356a6cd6f6e3b3431d77ef6349e71f35a3f20f1282', 5915654180],
    'model-00020-of-00033.safetensors': ['2a99eb089c192efd88b76cb4d8240f856676e815181d178ad20455b12838f5ff', 5915369112],
    'model-00021-of-00033.safetensors': ['57cc668d0b68ae0b1a5223234036712888ddd0b315eb5ca7cdf52f6b31edd764', 5915366556],
    'model-00022-of-00033.safetensors': ['d952a086930c4f50768fd07d5e3cdfe52e07ea3fa383932bc5588b3aab5a9156', 5915362700],
    'model-00023-of-00033.safetensors': ['977959a380295ab182329ee83a114825a3dbfaaf87c7808b0ab9f9ea94856ad8', 5915370744],
    'model-00024-of-00033.safetensors': ['9b4eaf470115a3ac2aefde4b1a6d9cd4d24082673a77a2873e977db2b6277282', 5915084584],
    'model-00025-of-00033.safetensors': ['e3d86fc1515efcef5fc7c0f24973bbdb4c6e325000e87522369e9e4af37f778a', 5915653356],
    'model-00026-of-00033.safetensors': ['8406524a4b12c2e730af90aae6eea7429109fca657d82f39a64d2f267ad8a401', 5915084552],
    'model-00027-of-00033.safetensors': ['25ab3e7ff088fb88acb73da9cd8e31d7d0c8769118fed9e0a721183928aefef2', 5915652748],
    'model-00028-of-00033.safetensors': ['848631eae2e329558e06e855c8f834efb7641675e4c95fc80b0237874cfb6689', 5915364828],
    'model-00029-of-00033.safetensors': ['895c58110f10ede18e65421445641b99e3abf25b101c3ffeebc7169c340f75de', 5915373784],
    'model-00030-of-00033.safetensors': ['f9f20b383224bdfa0149527de703ebeb5ec454f86e2fc039f962750290653a5f', 5915364980],
    'model-00031-of-00033.safetensors': ['886c74178470077ed856edbb4653b833afcb2dc027f8415fb25a1a883a40751f', 5915374216],
    'model-00032-of-00033.safetensors': ['69f40316685b6788631ad659788666475ab027ad3594f5426e0574527f2db40b', 5915364772],
    'model-00033-of-00033.safetensors': ['96f3b291b21c298e0fcc7a3d5ae59c84d14314235a06920d5bd39d8a220dc08a', 5915373392],
    'model.safetensors.index.json': ['ec3c50055c6bdd8360f86745e7f203440419f824310ea3ced81609aac20e8313', 16291474],
    'processor_config.json': ['aae38374c94b08cc9b0547c6e64f05b951bd9735cea571c6988f5ed552bed3ed', 909],
    'tokenizer.json': ['19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d', 20217442],
    'tokenizer_config.json': ['98b1271574f41abf89427ae2dda030d94dc9478f0edc5a8bd240db213c6fd5fc', 761],
}
NATIVE_RELEASES = {
    NANBEIGE: {
        "revision": NATIVE_REVISION,
        "files": NATIVE_FILES,
        "image": NATIVE_IMAGE,
        "parser": "qwen3",
    },
    GLM53_NVFP4: {
        "revision": GLM53_NVFP4_REVISION,
        "files": GLM53_NVFP4_FILES,
        "image": NATIVE_IMAGE,
        "parser": "glm47",
    },
}
GGUF_RELEASES = {
    DS41_IQ3: {
        "repo": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF",
        "subdir": "UD-IQ3_XXS",
        "revision": "d84dcdef7b153330554f89c54070152486b12b8f",
        "entry": "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00001-of-00007.gguf",
        "image": LLAMACPP_IMAGE,
        "lazy_engram": True,
        "files": {
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00001-of-00007.gguf": ["0e0633854de0e88cb0f48ee72d33ae0c09f504c166f7dddef5f939b9e9c44441", 5782365],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00002-of-00007.gguf": ["d07e3f2fba34c984166fcda12a608beb288ed916074472dca0a97c281bcc41fc", 48879762784],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00003-of-00007.gguf": ["640787145b3e72dc72a62a892c361c59d2e30a26c917515c026f193869288634", 48980484448],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00004-of-00007.gguf": ["e2efae90d0bb34865e55dbd07037159c03b330d25ec14cf693a06599a1b27658", 48920697696],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00005-of-00007.gguf": ["49e275de97a810c0be971e3bb6feaa2673e5d0cefe4a109c1bd959f234938078", 49790587232],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00006-of-00007.gguf": ["047624042041842af8c8fcb2cf3a4767fefbfc09e24b24f0868341002c152019", 36874497632],
            "DeepSeek-V4.1-Flash-1214-UD-IQ3_XXS-00007-of-00007.gguf": ["29919a8dc586c5b77b19fbab931847087581124de2a846922104721fbd1ab3bb", 161284798692],
        },
    },
    DS41_IQ2: {
        "repo": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF",
        "subdir": "UD-IQ2_XXS",
        "revision": "d84dcdef7b153330554f89c54070152486b12b8f",
        "entry": "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00001-of-00006.gguf",
        "image": LLAMACPP_IMAGE,
        "lazy_engram": True,
        "files": {
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00001-of-00006.gguf": ["a8c9b1b8f47f2fbc3075988a8018fc18a65bb927c86aad9315143db7c36544d0", 5782365],
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00002-of-00006.gguf": ["65de4f0f898ee8068f0817e8114f999dea63f4e06d51438632f0251a0f5627b0", 49955898528],
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00003-of-00006.gguf": ["bc677326ac1815424a424648bba16b00c9af13b1282c3ba9f45067f1265dd993", 49950677152],
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00004-of-00006.gguf": ["0ecbbb359fd4a513054055601ecd1b10b45d4fd8919960495f9aadeb7aafedb0", 48971472032],
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00005-of-00006.gguf": ["0ad37bcc349a6b025b689431a88cf6c90e60b2e7aa1649ba186225444c588773", 16419623840],
            "DeepSeek-V4.1-Flash-1214-UD-IQ2_XXS-00006-of-00006.gguf": ["f3bc6fdadc2a644899973fe3360753b521cf709faf2cf3b3d6ab8aea2efdc78e", 135172021792],
        },
    },
    DS41_IQ1_M: {
        "repo": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF",
        "subdir": "UD-IQ1_M",
        "revision": "d84dcdef7b153330554f89c54070152486b12b8f",
        "entry": "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00001-of-00005.gguf",
        "image": LLAMACPP_IMAGE,
        "lazy_engram": True,
        "files": {
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00001-of-00005.gguf": ["0043c09c0d63783321477d5fafd0193f005630fb1c57e949b491e33548cbb183", 5782365],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00002-of-00005.gguf": ["36bc7270971093bad1e2300ef99302121973e85c5b124c96bbc5608fa4f406eb", 49707334240],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00003-of-00005.gguf": ["630f1151db692d98b0f40d3c24c780233f741e5de2be0379454b51c57e3e3dc4", 49292779104],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00004-of-00005.gguf": ["0d67a5048cb6c18923149553d6690c5baf0b7fa4870aaf356b88d43ffd06e751", 40803169120],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_M-00005-of-00005.gguf": ["64315411878314acf0910127e2c8693ad854d37517953218bf9570ac8bff5371", 110595290592],
        },
    },
    DS41_IQ1_S: {
        "repo": "unsloth/DeepSeek-V4.1-Flash-1214-GGUF",
        "subdir": "UD-IQ1_S",
        "revision": "d84dcdef7b153330554f89c54070152486b12b8f",
        "entry": "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00001-of-00005.gguf",
        "image": LLAMACPP_IMAGE,
        "lazy_engram": True,
        "files": {
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00001-of-00005.gguf": ["db57d7c49eae10aeb69c8b15ebfe103716b22e8bebe247de19456f3396f8c6e8", 5782365],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00002-of-00005.gguf": ["ca57e3c3ff9bb4181b349c55e8da6ccba8ee25fa8ae5366801a3c35d227a95c5", 49120285760],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00003-of-00005.gguf": ["dc2afbeda2a6ffc1fa8a214efd8517c7f0a709885e1ae9cd8357dc29183231ce", 48899707968],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00004-of-00005.gguf": ["389ee98fcaa99d103585c9bd869b8fbf9469b968697466a9b74333a79948481c", 24358546240],
            "DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00005-of-00005.gguf": ["64315411878314acf0910127e2c8693ad854d37517953218bf9570ac8bff5371", 110595290592],
        },
    },
    GLM53_IQ4: {
        "repo": "unsloth/GLM-5.3-Flash-GGUF",
        "subdir": "UD-IQ4_XS",
        "revision": "a38483c8cd5df544f53d70fb281afe97369d5ab6",
        "entry": "GLM-5.3-Flash-UD-IQ4_XS-00001-of-00005.gguf",
        "image": LLAMACPP_IMAGE,
        "files": {
            "GLM-5.3-Flash-UD-IQ4_XS-00001-of-00005.gguf": ["c2f3b6ab98d3df844f322ea376059202d2eaeedcee1f0eff455345b86a137dbd", 9429984],
            "GLM-5.3-Flash-UD-IQ4_XS-00002-of-00005.gguf": ["7d64cf0395672c4322012841abec502ea7e20518299bb5e3069003f06f9e6de9", 49989334176],
            "GLM-5.3-Flash-UD-IQ4_XS-00003-of-00005.gguf": ["7c2c63c9c30f8060428fdf2ac935dbf2ee9ad8f771d62b6ae47a7f7f2c1520e7", 49607025280],
            "GLM-5.3-Flash-UD-IQ4_XS-00004-of-00005.gguf": ["06c90f191871317c92dd9d25a353b687aed44c50f3ac6c713e9fe410bc2d26dd", 49486530144],
            "GLM-5.3-Flash-UD-IQ4_XS-00005-of-00005.gguf": ["66ebf9ec85e04d3f44af674ae4f694acbc89cc53db75e42f2f4d3646bf321c0d", 7729791616],
        },
    },
}
MODEL_DISKS = {
    FLASH: 160,
    NANBEIGE: 160,
    GLM53_IQ4: 224,
    DS41_IQ1_S: 288,
    DS41_IQ1_M: 288,
    GLM53_NVFP4: 288,
    DS41_IQ2: 352,
    DS41_IQ3: 448,
}
MODEL_MIN_VRAM = {
    DS41_IQ1_S: 80,
    DS41_IQ1_M: 80,
    DS41_IQ2: 80,
    FLASH: 141,
    NANBEIGE: 141,
    GLM53_IQ4: 180,
    GLM53_NVFP4: 270,
    DS41_IQ3: 270,
}
# (weight_vram_gib, host_ram_gib, overhead_gib, kv_kib_per_tok, runner, size_gb, est_setup_min)
MODEL_PROFILES = {
    MODELS[0]: (24.0, 18.0, 2.5, 24.0, "ollama", 37.0, 2),
    FLASH: (72.0, 56.0, 4.5, 40.0, "ollama", 120.1, 4),
    # KV 64 KiB/token: 16 attention layers x 4 KV heads x 256 dims x K+V at f16; a 262,144-token run
    # on an RTX A6000 (2026-12-19) measured about 32.6 GiB in total, which matches.
    MODELS[2]: (17.5, 8.0, 2.0, 64.0, "ollama", 17.7, 1),
    NANBEIGE: (62.0, 16.0, 6.0, 160.0, "vllm", 66.3, 3),
    DS41_IQ3: (217.4, 158.0, 4.5, 36.0, "llamacpp", 394.7, 9),
    DS41_IQ2: (154.0, 134.0, 4.5, 36.0, "llamacpp", 300.5, 7),
    DS41_IQ1_M: (130.2, 112.0, 4.5, 36.0, "llamacpp", 250.4, 6),
    DS41_IQ1_S: (114.0, 112.0, 4.5, 36.0, "llamacpp", 233.0, 5),
    GLM53_NVFP4: (190.4, 24.0, 8.0, 32.0, "vllm", 204.5, 5),
    GLM53_IQ4: (146.1, 18.0, 4.5, 48.0, "llamacpp", 156.8, 4),
}
# Verified GGUF tensor breakdown for hybrid MoE offload + lazy Engram SSD streaming:
# (dense_gib, moe_gib, n_moe_layers, engram_ssd_gib, engram_hot_ram_gib, full_gpu_threshold_gib)
MOE_OFFLOAD_SPECS = {
    DS41_IQ1_S: (6.7, 107.3, 40, 103.0, 24.0, 134.0),
    DS41_IQ1_M: (7.1, 123.1, 40, 103.0, 24.0, 150.0),
    DS41_IQ2: (7.8, 146.1, 40, 125.9, 28.0, 174.0),
    DS41_IQ3: (8.5, 208.9, 40, 150.2, 32.0, 240.0),
}
# (active_param_gib, base_quality_pct, quant_short)
MODEL_PERF = {
    MODELS[0]: (3.2, 99.4, "Q4_K_M"),
    FLASH: (6.4, 99.6, "Q4_K_M"),
    MODELS[2]: (17.5, 99.1, "Q4_K_M"),
    NANBEIGE: (62.0, 100.0, "BF16"),
    DS41_IQ3: (13.5, 98.8, "UD-IQ3_XXS"),
    DS41_IQ2: (10.2, 96.8, "UD-IQ2_XXS"),
    DS41_IQ1_M: (8.6, 95.6, "UD-IQ1_M"),
    DS41_IQ1_S: (7.6, 93.4, "UD-IQ1_S"),
    GLM53_NVFP4: (14.5, 99.5, "NVFP4"),
    GLM53_IQ4: (11.8, 99.0, "UD-IQ4_XS"),
}
MODEL_VARIANT_GROUPS = (
    (DS41_IQ1_S, DS41_IQ1_M, DS41_IQ2, DS41_IQ3),
    (GLM53_IQ4, GLM53_NVFP4),
)
KV_TYPES = ("auto", "f16", "f8_e4m3", "q8_0", "q8_0/q4_0", "q4_0")
KV_LABELS = {
    "auto": "Auto (native)",
    "f16": "FP16 (lossless)",
    "f8_e4m3": "FP8 (f8_e4m3 · 2x)",
    "q8_0": "Q8_0 (8-bit · 1.9x)",
    "q8_0/q4_0": "K8/V4 (q8_0/q4_0 · 2.5x)",
    "q4_0": "Q4_0 (4-bit · 3.5x)",
}
KV_SHORT = {
    "auto": "Auto",
    "f16": "FP16",
    "f8_e4m3": "FP8",
    "q8_0": "Q8_0",
    "q8_0/q4_0": "K8/V4",
    "q4_0": "Q4_0",
}
KV_SCALE = {
    "auto": 1.0,
    "f16": 1.0,
    "f8_e4m3": 0.50,
    "q8_0": 0.53125,
    "q8_0/q4_0": 0.40625,
    "q4_0": 0.28125,
}
KV_QUALITY_DELTA = {
    "auto": 0.0,
    "f16": 0.0,
    "f8_e4m3": -0.1,
    "q8_0": -0.1,
    "q8_0/q4_0": -0.4,
    "q4_0": -0.9,
}
ENGRAM_MODES = ("auto", "cpu", "gpu")
CTX_STEPS = (
    16384, 24576, 32768, 49152, 65536, 98304, 131072,
    196608, 262144, 393216, 524288, 786432, 1048576, 1572864, 2097152,
)
REPLY_STEPS = (4096, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072)
IDLE_STEPS = (5, 10, 15, 30, 45, 60, 90, 120, 0)
TIMEOUT_STEPS = (0, 120, 300, 600, 900, 1800, 3600)
MINUTE_STEPS = (15, 30, 45, 60, 90, 120, 180, 240, 360, 480)
SUBAGENT_STEPS = (0, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 49, 63)
DEPTH_STEPS = (0, 1, 2, 3, 4, 6, 8, 12, 16)
SPAWN_DEPTH_STEPS = (0, 1, 2, 3, 4)
RAM_KV_CACHE_STEPS = (-1, 0, 2, 4, 8, 12, 16, 24, 32, 48, 64)


def runner_for_model(model):
    profile = MODEL_PROFILES.get(model)
    return profile[4] if profile else "ollama"


def kv_options_for_model(model):
    runner = runner_for_model(model)
    if runner == "llamacpp":
        return ("auto", "f16", "f8_e4m3", "q8_0", "q8_0/q4_0", "q4_0")
    if runner == "vllm":
        return ("auto", "f8_e4m3", "f16") if model == GLM53_NVFP4 else ("auto", "f16", "f8_e4m3")
    return ("auto", "f16", "q8_0", "q4_0")


# Engines a user may pick per model. TESolo v3 is ToolsEnabled's own paged-KV engine for Qwen 4
# (sm_89 / sm_120a cards); its memory and speed come from the shared physics in tegpu_presets.
ENGINE_LABELS = {"ollama": "Ollama", "llamacpp": "llama.cpp", "vllm": "vLLM", "tesolo-v3": "TESolo v3"}
TESOLO_V3_MODELS = ("qwen4:35b-a3b",)


def tesolo_v3_available():
    """TESolo v3 rentals need the boot module and a linked Drive FastCache holding its files on this computer."""
    return bool(V3_BOOT_SOURCE) and teq_source is not None and teq_source.ready()


def engine_options_for_model(model):
    base = runner_for_model(model)
    return (base, "tesolo-v3") if model in TESOLO_V3_MODELS and tesolo_v3_available() else (base,)


def engine_for(model, settings=None):
    eng = (settings or {}).get("engine")
    return eng if eng in engine_options_for_model(model) else runner_for_model(model)


def shared_pool(model, settings=None):
    """True when one KV pool is shared by every slot (llama.cpp unified KV, TESolo v3 paged KV)."""
    return engine_for(model, settings) in ("llamacpp", "tesolo-v3")


def engram_options_for_model(model):
    if runner_for_model(model) == "llamacpp":
        return ("cpu", "gpu")
    return ("gpu",)


def model_variants_for(model):
    for grp in MODEL_VARIANT_GROUPS:
        if model in grp:
            return grp
    return (model,) if model in MODELS else ()


def model_quant_short(model):
    if model in MODEL_PERF:
        return MODEL_PERF[model][2]
    if model == "personal-gguf" or model == "local-gguf":
        return "GGUF [file]"
    return "Custom"


def gpu_bandwidth_gbs(vram, label=""):
    low = str(label or "").lower()
    v = float(vram or 0)
    if "b300" in low or v >= 260:
        return 8000.0
    if "b200" in low or v >= 175:
        return 8000.0
    if "h200" in low or v >= 135:
        return 4800.0
    if "h100" in low:
        return 3350.0
    if "6000" in low or 90 <= v <= 105:
        return 1792.0
    if "a100" in low or v >= 78:
        return 2039.0
    return 864.0


def _effective_kv_kib(model, base_kv_kib, kv_type):
    kt = kv_type if kv_type in KV_SCALE else "auto"
    if model == GLM53_NVFP4:
        # GLM53_NVFP4 defaults to --kv-cache-dtype fp8 (32 KiB/tok); f16 doubles it.
        return base_kv_kib * (2.0 if kt == "f16" else 1.0)
    return base_kv_kib * KV_SCALE[kt]


def disk_size(model):
    return MODEL_DISKS.get(model, 100)


def min_vram(model):
    return MODEL_MIN_VRAM.get(model, 0)


def host_ram_gib(row_or_preset):
    preset = getattr(row_or_preset, "preset", row_or_preset)
    if not isinstance(preset, str):
        return None
    match = re.fullmatch(r"1gpu-(\d+)vcpu-(\d+)gb", preset)
    return int(match[2]) if match else None


def _min_gpu_label(vram_needed, ram_needed=0.0, *, min_required=0):
    need_v = max(float(vram_needed or 0), float(min_required or 0))
    need_r = float(ram_needed or 0)
    tiers = (
        (48, 32, "L40S 48 GB+"),
        (80, 200, "H100 80 GB+"),
        (96, 218, "RTX PRO 6000 96 GB+"),
        (141, 200, "H200 141 GB+"),
        (180, 224, "B200 180 GB+"),
        (270, 346, "B300 270 GB"),
    )
    for cap_v, cap_r, label in tiers:
        if need_v <= cap_v and need_r <= cap_r:
            return label
    return "EXCEEDS ALL SINGLE GPUs (WILL OOM)"


def _moe_offload_plan(model, vram_cap, vram_kv, vram_ovh, engram="auto"):
    """Compute llama.cpp -ncmoe + --moe-cache-mib split for hybrid GPU+RAM MoE serving."""
    spec = MOE_OFFLOAD_SPECS.get(model)
    if not spec or engram == "gpu" or vram_cap is None:
        return None
    dense_gib, moe_gib, n_layers, _engram_ssd, engram_hot_ram, full_thresh = spec
    vram_f = float(vram_cap)
    need_v = min_vram(model)
    if vram_f < need_v or vram_f >= full_thresh:
        return None
    safety = max(8.5, vram_f * 0.09)
    rem_base = vram_f - safety - (dense_gib + vram_kv + vram_ovh)
    cache_mib = 4096 if rem_base >= 12.0 else (2048 if rem_base >= 6.0 else 0)
    avail_moe = rem_base - (cache_mib / 1024.0)
    layer_budget = (moe_gib / n_layers) * 1.05
    gpu_layers = max(0, min(n_layers - 1, int(avail_moe // layer_budget))) if avail_moe > 0 else 0
    n_cpu_moe = n_layers - gpu_layers
    gpu_moe_gib = (gpu_layers / n_layers) * moe_gib
    cpu_moe_gib = moe_gib - gpu_moe_gib
    vram_weights = round(dense_gib + gpu_moe_gib + (cache_mib / 1024.0), 1)
    ram_used = round(cpu_moe_gib + engram_hot_ram + 12.0, 1)
    return {
        "n_cpu_moe": n_cpu_moe,
        "gpu_layers": gpu_layers,
        "n_layers": n_layers,
        "moe_cache_mib": cache_mib,
        "vram_weights": vram_weights,
        "ram_used": ram_used,
        "cpu_moe_gib": round(cpu_moe_gib, 1),
    }


def estimate_model_need(model, settings=None, *, file_bytes=None):
    """Estimate VRAM, host RAM and minimum GPU class before a GPU is selected."""
    cfg = checked_settings(settings) if settings is not None else preset_settings("standard")
    slots, context, output_limit = cfg["slots"], cfg["context"], cfg["output_limit"]
    kv_type = cfg.get("kv_type", "auto")
    if kv_type not in kv_options_for_model(model):
        kv_type = "auto"
    engram = cfg.get("engram", "auto")
    raw_pool = int(cfg.get("kv_pool") or 0)
    profile = MODEL_PROFILES.get(model)
    if profile is None:
        if file_bytes and type(file_bytes) is int and file_bytes > 0:
            w_gib = round(file_bytes / (1024.0 ** 3), 1)
            ram_gib, ovh_gib, base_kv_kib, runner, size_gb, setup_min = 12.0, 3.0, 96.0, "ollama", round(file_bytes / 1e9, 1), max(1, int(file_bytes / (25 * 1024**3)) + 1)
        else:
            eff_pool = max(context, raw_pool) if raw_pool > 0 else context
            return {
                "known": False, "runner": "ollama", "vram_weights": 0.0, "vram_kv": 0.0,
                "vram_overhead": 0.0, "vram_used": 0.0, "ram_used": 0.0,
                "size_gb": 0.0, "est_setup_min": 1, "min_gpu": "Any GPU",
                "output_bad": output_limit >= context,
                "kv_type": kv_type, "engram": engram, "effective_pool": eff_pool,
            }
    else:
        w_gib, ram_gib, ovh_gib, base_kv_kib, runner, size_gb, setup_min = profile
    kv_kib = _effective_kv_kib(model, base_kv_kib, kv_type)
    if runner == "llamacpp" and engram == "gpu":
        engram_preload = max(0.0, ram_gib - 16.0)
        w_gib = w_gib + engram_preload
        ram_gib = min(ram_gib, 16.0)
    if runner == "llamacpp":
        eff_pool = max(context, raw_pool) if raw_pool > 0 else context
        kv_tokens = eff_pool
    else:
        eff_pool = max(slots * context, raw_pool) if raw_pool > 0 else slots * context
        kv_tokens = eff_pool
    vram_kv = (kv_tokens * kv_kib) / (1024.0 * 1024.0)
    vram_single_kv = (context * kv_kib) / (1024.0 * 1024.0)
    slot_scratch = max(0, slots - 1) * (1.2 if runner == "llamacpp" else 0.35)
    vram_ovh = ovh_gib + slot_scratch
    vram_used = w_gib + vram_kv + vram_ovh
    vram_min_boot = w_gib + vram_single_kv + vram_ovh
    need_vram_for_tier = (vram_min_boot / 0.88) if runner == "vllm" else vram_used
    min_gpu_lbl = _min_gpu_label(need_vram_for_tier, ram_gib, min_required=min_vram(model))
    if model in MOE_OFFLOAD_SPECS and engram != "gpu" and min_vram(model) < MOE_OFFLOAD_SPECS[model][5]:
        hybrid_tiers = (
            (80, 200, "H100 80 GB+"),
            (96, 218, "RTX PRO 6000 96 GB+"),
            (141, 200, "H200 141 GB+"),
            (180, 224, "B200 180 GB+"),
            (270, 346, "B300 270 GB"),
        )
        min_gpu_lbl = "EXCEEDS ALL SINGLE GPUs (WILL OOM)"
        for cap_v, cap_r, lbl in hybrid_tiers:
            if cap_v < min_vram(model):
                continue
            off = _moe_offload_plan(model, cap_v, vram_kv, vram_ovh, engram)
            eff_v = (off["vram_weights"] + vram_kv + vram_ovh) if off else vram_used
            eff_r = off["ram_used"] if off else ram_gib
            if eff_v <= cap_v - max(4.0, cap_v * 0.04) and eff_r <= cap_r:
                min_gpu_lbl = lbl
                break
    return {
        "known": True,
        "runner": runner,
        "vram_weights": round(w_gib, 1),
        "vram_kv": round(vram_kv, 1),
        "vram_single_kv": round(vram_single_kv, 1),
        "vram_overhead": round(vram_ovh, 1),
        "vram_used": round(vram_used, 1),
        "vram_min_boot": round(vram_min_boot, 1),
        "ram_used": round(ram_gib, 1),
        "size_gb": size_gb,
        "est_setup_min": setup_min,
        "min_gpu": min_gpu_lbl,
        "output_bad": output_limit >= context,
        "slots": slots,
        "context": context,
        "effective_pool": eff_pool,
        "kv_type": kv_type,
        "engram": engram,
        "output_limit": output_limit,
    }


def assess_fit(
    model,
    vram,
    *,
    ram=None,
    settings=None,
    minutes_val=None,
    tier="on_demand",
    evict_30d_pct=-1.0,
    file_bytes=None,
):
    """Evaluate VRAM, host RAM, KV cache, limits, download time and eviction risks."""
    cfg = checked_settings(settings) if settings is not None else preset_settings("standard")
    est = estimate_model_need(model, cfg, file_bytes=file_bytes)
    vram_cap = float(vram or 0)
    ram_cap = float(ram) if ram is not None and ram > 0 else None
    runner = est["runner"]

    tp = _presets_catalog()
    if (
        tp is not None
        and hasattr(tp, "evaluate_config")
        and file_bytes is None
        and vram_cap > 0
        and tp.resolve_model(model) is not None
    ):
        tp_s = dict(cfg, ctx=cfg["context"], per_instance_ctx=cfg["context"])
        ev_tp = tp.evaluate_config(
            None,
            model,
            tp_s,
            vram_gb=vram_cap,
            ram_gb=ram_cap,
            vendor="rental",
            minutes_val=minutes_val,
            tier=tier,
            evict_30d_pct=evict_30d_pct,
        )
        mem = ev_tp["memory"]
        vram_weights = float(mem["weights_gib"])
        vram_kv = float(mem["kv_gib"])
        vram_ovh = float(mem["overhead_gib"])
        vram_used = round(float(mem["vram_peak_gib"]), 1)
        eff_cap = round(float(mem["vram_effective_cap_gib"]), 1)
        vram_free = round(float(mem["vram_free_gib"]), 1)
        vram_pct = round(float(mem["vram_pct"]), 1)
        ram_used = round(float(mem["ram_gib"]), 1)
        ram_eff_cap = float(mem["ram_cap_gib"]) if ram_cap is not None else None
        ram_pct = round(float(mem["ram_pct"]), 1) if ram_cap is not None else 0.0
        n_cpu_moe = int(mem.get("n_cpu_moe") or 0)
        moe_cache_mib = int(mem.get("moe_cache_mib") or 0)
        tp_lvl = str(ev_tp.get("fit_level") or "ok")
        level = "danger" if tp_lvl in ("danger", "hard_block") else ("warn" if tp_lvl == "warn" else "ok")
        code_prefixes = {
            "OLLAMA_CPU_SPILL": "VRAM OVERFLOW — Ollama CPU spill: ",
            "VRAM_OOM_CRASH": "VRAM OVERFLOW — WILL CRASH (OOM): ",
            "VLLM_STARTUP_CRASH": "GUARANTEED vLLM STARTUP CRASH (OOM): ",
            "HOST_RAM_OOM": "HOST RAM OVERFLOW — WILL OOM-KILL: ",
            "HOST_RAM_OVERFLOW": "HOST RAM OVERFLOW — WILL OOM-KILL: ",
            "INVALID_TOKEN_LIMITS": "INVALID TOKEN LIMITS: ",
            "SHORT_RENTAL_LARGE_DOWNLOAD": "SHORT RENTAL FOR HUGE DOWNLOAD: ",
            "SPOT_HIGH_EVICTION": "HIGH SPOT EVICTION RISK: ",
            "SHARED_KV_POOL": "SHARED KV POOL: ",
            "NON_BLACKWELL_NVFP4": "NON-BLACKWELL ARCHITECTURE: ",
        }
        reasons = []
        warns = []
        fix_hint = ""
        for w in (ev_tp.get("warnings") or ()):
            code = str(w.get("code") or "")
            sev = str(w.get("severity") or "warn")
            msg_txt = str(w.get("message") or "")
            if code == "VRAM_OOM_CRASH" and runner == "vllm":
                pref = "GUARANTEED vLLM STARTUP CRASH (OOM) / VRAM OVERFLOW: "
            else:
                pref = code_prefixes.get(code, "")
            full_msg = msg_txt if (not pref or pref.split(":")[0] in msg_txt.upper()) else (pref + msg_txt)
            if sev in ("danger", "hard_block"):
                reasons.append(full_msg)
            else:
                warns.append(full_msg)
            if not fix_hint and w.get("fix"):
                fix_hint = str(w["fix"])
        if (
            runner == "llamacpp"
            and cfg["slots"] > 1
            and (est["effective_pool"] // cfg["slots"]) < 16384
            and not any("SHARED KV POOL" in r.upper() for r in (reasons + warns))
        ):
            per_slot = setting_text("context", est["effective_pool"] // cfg["slots"])
            warns.append(
                f"SHARED KV POOL: llama.cpp splits {setting_text('context', est['effective_pool'])} across "
                f"{cfg['slots']} slots (~{per_slot} each). Raise KV pool or lower slots."
            )
            if level == "ok":
                level = "warn"
        all_reasons = reasons + warns
        tp_head = str(ev_tp.get("headline") or "")
        if level == "danger":
            if runner == "ollama" and vram_used > eff_cap:
                headline = f"CPU SPILL (VERY SLOW) · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM"
            elif cfg["output_limit"] >= cfg["context"]:
                headline = "INVALID LIMITS · Reply >= Context"
            elif ram_eff_cap is not None and ram_used > ram_eff_cap:
                headline = f"WILL CRASH (RAM OOM) · ~{ram_used:.0f}/{int(ram_eff_cap)}G RAM"
            elif vram_used > eff_cap:
                headline = f"WILL CRASH (OOM) · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM"
            else:
                headline = tp_head or f"HIGH RISK · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM"
        elif level == "warn":
            headline = warns[0] if warns else tp_head
        else:
            headline = tp_head or f"Fits · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM ({vram_free:.0f}G free)"
        ram_txt = f" · ~{ram_used:.0f}/{int(ram_eff_cap)} GiB RAM ({ram_pct:.0f}%)" if ram_eff_cap else f" · ~{ram_used:.0f} GiB RAM"
        cap_note = f"{eff_cap:.0f} GiB vLLM cap" if runner == "vllm" else f"{int(vram_cap)} GiB VRAM"
        off_note = f" · -ncmoe {n_cpu_moe}" if n_cpu_moe > 0 else ""
        memory_line = (
            f"~{vram_used:.1f} / {cap_note} "
            f"({vram_weights:.0f}G weights + {vram_kv:.1f}G KV + {vram_ovh:.1f}G runtime, "
            f"{vram_free:+.1f}G free){ram_txt}{off_note}"
        )
        return {
            "level": level,
            "known": bool(ev_tp.get("known", est["known"])),
            "runner": str(ev_tp.get("engine") or runner),
            "vram_weights": vram_weights,
            "vram_kv": vram_kv,
            "vram_overhead": vram_ovh,
            "vram_used": vram_used,
            "vram_cap": vram_cap,
            "vram_effective_cap": eff_cap,
            "vram_free": vram_free,
            "vram_pct": vram_pct,
            "ram_used": ram_used,
            "ram_cap": ram_cap,
            "ram_pct": ram_pct,
            "n_cpu_moe": n_cpu_moe,
            "moe_cache_mib": moe_cache_mib,
            "min_gpu": est["min_gpu"],
            "headline": headline,
            "reasons": all_reasons,
            "fix_hint": fix_hint,
            "memory_line": memory_line,
        }

    reasons = []
    warns = []
    level = "ok"
    fix_hint = ""

    hw_issue = model_issue(model, int(vram_cap)) if model in MODELS else ""
    if model == PERSONAL_MODEL and file_bytes:
        try:
            personal_fit(file_bytes, int(vram_cap))
        except ValueError as exc:
            hw_issue = str(exc)

    runner = est["runner"]
    offload = (
        _moe_offload_plan(model, vram_cap, est["vram_kv"], est["vram_overhead"], est["engram"])
        if (est["known"] and not hw_issue)
        else None
    )
    eff_cap = round(vram_cap * 0.88, 1) if runner == "vllm" else vram_cap
    vram_weights = offload["vram_weights"] if offload else est["vram_weights"]
    vram_used = round(vram_weights + est["vram_kv"] + est["vram_overhead"], 1) if offload else est["vram_used"]
    vram_free = round(eff_cap - vram_used, 1) if est["known"] else vram_cap
    vram_pct = round((vram_used / eff_cap) * 100.0, 1) if (est["known"] and eff_cap > 0) else 0.0
    ram_used = offload["ram_used"] if offload else est["ram_used"]
    ram_pct = round((ram_used / ram_cap) * 100.0, 1) if (est["known"] and ram_cap) else 0.0
    n_cpu_moe = offload["n_cpu_moe"] if offload else 0
    moe_cache_mib = offload["moe_cache_mib"] if offload else 0

    if hw_issue:
        # Owner rule policy/D5: never hard-block user choices on GPU/VRAM size; warn transparently
        # and require explicit RENT UNSAFE override confirmation before billing.
        level = "danger"
        need = min_vram(model)
        if need and est["known"]:
            if runner == "ollama":
                reasons.append(
                    f"VRAM DEFICIT — Ollama will spill layers to CPU (very slow): Weights need ~{est['vram_weights']:.0f} GiB VRAM "
                    f"(recommended {need} GB+ GPU) vs {int(vram_cap)} GB on this GPU."
                )
            else:
                reasons.append(
                    f"CRITICAL VRAM DEFICIT — LIKELY OOM CRASH: Weights need ~{est['vram_weights']:.0f} GiB VRAM "
                    f"(recommended {need} GB+ GPU) vs {int(vram_cap)} GB on this GPU."
                )
        else:
            reasons.append(f"HIGH MEMORY RISK: {hw_issue}")
        fix_hint = hw_issue

    if est["known"]:
        if runner == "vllm" and est["vram_min_boot"] > eff_cap:
            over = est["vram_min_boot"] - eff_cap
            reasons.append(
                f"GUARANTEED vLLM STARTUP CRASH (OOM): ~{est['vram_min_boot']:.1f} GiB needed "
                f"vs {eff_cap:.1f} GiB vLLM budget (0.88 × {int(vram_cap)} GB, +{over:.1f} GiB OVER)."
            )
            level = "danger"
            fix_hint = fix_hint or "Lower context/slots (S) or choose a larger GPU."
        elif vram_used > eff_cap:
            over = vram_used - eff_cap
            if runner == "vllm" and over <= max(8.0, eff_cap * 0.12):
                warns.append(
                    f"KV PRESSURE (vLLM): Peak {cfg['slots']}×{setting_text('context', cfg['context'])} "
                    f"(~{vram_used:.1f} GiB) exceeds {eff_cap:.1f} GiB vLLM budget — parallel turns will queue/preempt."
                )
            elif runner == "ollama":
                reasons.append(
                    f"VRAM OVERFLOW — Ollama will move layers to the CPU and run far slower: Est. ~{vram_used:.1f} GiB needed "
                    f"({vram_weights:.0f}G weights + {est['vram_kv']:.1f}G KV + {est['vram_overhead']:.1f}G runtime) "
                    f"vs {eff_cap:.1f} GiB VRAM (+{over:.1f} GiB OVER)."
                )
                level = "danger"
                fix_hint = fix_hint or "Lower slots or context (S) or pick a larger GPU."
            else:
                reasons.append(
                    f"CRITICAL VRAM OVERFLOW — WILL CRASH (CUDA OOM): Est. ~{vram_used:.1f} GiB needed "
                    f"({vram_weights:.0f}G weights + {est['vram_kv']:.1f}G KV + {est['vram_overhead']:.1f}G runtime) "
                    f"vs {eff_cap:.1f} GiB usable VRAM (+{over:.1f} GiB OVER)!"
                )
                level = "danger"
                fix_hint = fix_hint or "Lower slots or context (S) or pick a larger GPU."
        elif vram_free < min(2.0, vram_cap * 0.03):
            if runner == "ollama":
                warns.append(
                    f"TIGHT VRAM: Only ~{vram_free:.1f} GiB headroom ({vram_pct:.0f}% full) — "
                    f"Ollama may spill layers to CPU RAM on long prompts."
                )
            else:
                reasons.append(
                    f"CRITICAL OOM RISK: Only ~{vram_free:.1f} GiB VRAM headroom left ({vram_pct:.0f}% full) — "
                    f"likely CUDA OOM crash on boot or long prompts!"
                )
                level = "danger"
                fix_hint = fix_hint or "Reduce context/slots (S) for safe headroom."
        elif vram_free < min(4.0, vram_cap * 0.06):
            warns.append(
                f"TIGHT VRAM: Only ~{vram_free:.1f} GiB headroom ({vram_pct:.0f}% used) — long prompts may spill or OOM."
            )

        if ram_cap is not None and ram_used > ram_cap:
            over_r = ram_used - ram_cap
            reasons.append(
                f"CRITICAL HOST RAM OVERFLOW — WILL OOM-KILL: Est. ~{ram_used:.0f} GiB RAM needed "
                f"vs {int(ram_cap)} GiB host RAM (+{over_r:.0f} GiB OVER — Linux OOM-killer will kill the server!)."
            )
            level = "danger"
            fix_hint = fix_hint or "Pick a host preset with more system RAM or a smaller model."
        elif ram_cap is not None and ram_pct >= 88.0:
            warns.append(
                f"HIGH HOST RAM: ~{ram_used:.0f} / {int(ram_cap)} GiB ({ram_pct:.0f}%) — paging or OOM-kill risk."
            )

        if runner == "llamacpp" and cfg["slots"] > 1 and (est["effective_pool"] // cfg["slots"]) < 16384:
            per_slot = setting_text("context", est["effective_pool"] // cfg["slots"])
            warns.append(
                f"SHARED KV POOL: llama.cpp splits {setting_text('context', est['effective_pool'])} across "
                f"{cfg['slots']} slots (~{per_slot} each). Raise KV pool or lower slots."
            )

        if minutes_val is not None and est["size_gb"] >= 120.0 and minutes_val < est["est_setup_min"] * 3:
            warns.append(
                f"SHORT RENTAL FOR HUGE DOWNLOAD: ~{est['size_gb']:.0f} GB download + load takes "
                f"~{est['est_setup_min']}–{est['est_setup_min'] + 5} min out of your {minutes_val} min rental!"
            )

        if tier == "preemptible" and evict_30d_pct >= 20.0 and est["size_gb"] >= 120.0:
            warns.append(
                f"HIGH SPOT EVICTION RISK: {evict_30d_pct:.1f}% 30d eviction on a ~{est['size_gb']:.0f} GB model "
                f"(~{est['est_setup_min']}–{est['est_setup_min'] + 5} min download) — Spot may reclaim before it loads!"
            )

    if cfg["output_limit"] >= cfg["context"]:
        reasons.append(
            f"INVALID TOKEN LIMITS: Reply limit ({setting_text('output_limit', cfg['output_limit'])}) "
            f">= Context ({setting_text('context', cfg['context'])}) — zero room left for your prompt!"
        )
        level = "danger"
        fix_hint = fix_hint or "Raise context or lower reply tokens (S)."

    if level == "ok" and warns:
        level = "warn"
    all_reasons = reasons + warns
    if level == "danger":
        headline = (
            f"CPU SPILL (VERY SLOW) · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM"
            if est["known"] and runner == "ollama" and (vram_used > eff_cap or hw_issue)
            else (
                f"LIKELY OOM · Recommended {est['min_gpu']}"
                if hw_issue and est["known"]
                else (
                    f"WILL CRASH (OOM) · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM"
                    if est["known"] and vram_used > eff_cap
                    else (
                        f"WILL CRASH (RAM OOM) · ~{ram_used:.0f}/{int(ram_cap)}G RAM"
                        if est["known"] and ram_cap and ram_used > ram_cap
                        else (
                            "INVALID LIMITS · Reply >= Context"
                            if cfg["output_limit"] >= cfg["context"]
                            else f"CRITICAL OOM RISK · Only {vram_free:.1f}G free"
                        )
                    )
                )
            )
        )
    elif level == "warn":
        headline = warns[0]
    else:
        if est["known"]:
            if offload:
                headline = (
                    f"Fits (Hybrid MoE) · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM "
                    f"· {n_cpu_moe}/{offload['n_layers']} MoE on RAM + Engram SSD"
                )
            else:
                headline = f"Fits · ~{vram_used:.0f}/{eff_cap:.0f}G VRAM ({vram_free:.0f}G free)"
        else:
            headline = "Fits GPU"

    if est["known"]:
        ram_txt = f" · ~{ram_used:.0f}/{int(ram_cap)} GiB RAM ({ram_pct:.0f}%)" if ram_cap else f" · ~{ram_used:.0f} GiB RAM"
        cap_note = f"{eff_cap:.0f} GiB vLLM cap" if runner == "vllm" else f"{int(vram_cap)} GiB VRAM"
        off_note = f" · -ncmoe {n_cpu_moe} + Engram SSD" if offload else ""
        memory_line = (
            f"~{vram_used:.1f} / {cap_note} "
            f"({vram_weights:.0f}G weights + {est['vram_kv']:.1f}G KV + {est['vram_overhead']:.1f}G runtime, "
            f"{vram_free:+.1f}G free){ram_txt}{off_note}"
        )
    else:
        memory_line = ""

    return {
        "level": level,
        "known": est["known"],
        "runner": runner,
        "vram_weights": vram_weights,
        "vram_kv": est["vram_kv"],
        "vram_overhead": est["vram_overhead"],
        "vram_used": vram_used,
        "vram_cap": vram_cap,
        "vram_effective_cap": eff_cap,
        "vram_free": vram_free,
        "vram_pct": vram_pct,
        "ram_used": ram_used,
        "ram_cap": ram_cap,
        "ram_pct": ram_pct,
        "n_cpu_moe": n_cpu_moe,
        "moe_cache_mib": moe_cache_mib,
        "min_gpu": est["min_gpu"],
        "headline": headline,
        "reasons": all_reasons,
        "fix_hint": fix_hint,
        "memory_line": memory_line,
    }


def model_issue(model, vram, mode="api"):
    need = min_vram(model)
    if need == 80 and vram < 80:
        return "Choose H100 (80 GB) / RTX PRO 6000 (96 GB) or larger for this model."
    if need == 141 and vram < 141:
        return "Choose H200 (141 GB+) for this model or pick a smaller model."
    if need == 180 and vram < 180:
        return "Choose B200 (180 GB) or B300 (270 GB) for this model."
    if need == 270 and vram < 270:
        return "Choose B300 (270 GB) for this model or pick a B200 variant."
    return ""


def require_fit(model, vram, mode="api"):
    """Advisory fit check (policy/D5: never hard-block user GPU/model choices; warnings handled in assess_fit)."""
    return model_issue(model, vram, mode)


def model_download_bytes(model):
    """Total verified weight bytes downloaded onto a rental host for this model."""
    if model in PINS:
        return int(PINS[model][2])
    if model in GGUF_RELEASES:
        return sum(int(meta[1]) for meta in GGUF_RELEASES[model]["files"].values())
    if model in NATIVE_RELEASES:
        return sum(int(meta[1]) for meta in NATIVE_RELEASES[model]["files"].values())
    return 0

# Ollama 0.40.22. Keep the exact image used for catalog and GGUF imports.
IMAGE = "ollama/ollama@sha256:d7edb5650ebf7affccf385e66c64dd65c73bb4d49b8d56f9d1250f5873ffcc06"


def display(value):
    return "".join(c for c in str(value) if c.isprintable())


def model_tag(value):
    tag = value.strip() if isinstance(value, str) else ""
    for known in MODELS:
        if tag.casefold() == known.casefold():
            return known
    raise ValueError("Choose an exact listed release. Other versions have no reviewed hash.")


UPLOAD = "Upload a GGUF file · exact catalog copy"
PERSONAL = "Upload your own GGUF · unreviewed"
PERSONAL_MODEL = "personal-gguf"
TAG = "Enter a model tag · listed releases only"
OPTIONS = (*MODELS, UPLOAD, TAG, PERSONAL)
KEYS = "1234567890"[:len(MODELS)] + "UTP"


def personal_fit(size, vram):
    """Leave room for the runtime, cache and system disk."""
    if type(size) is not int or size < 24 or type(vram) is not int:
        raise ValueError("Invalid personal GGUF size or GPU memory.")
    maximum = min(80, max(0, vram - 8))
    if size > maximum * 1024**3:
        raise ValueError(f"This GPU fits a personal GGUF up to {maximum} GiB. Choose a smaller file or a larger GPU.")


def model_label(item, room=128):
    if item not in MODELS:
        return item
    tag, name, params, size, use = CATALOG[MODELS.index(item)]
    title = f"{name} {params}"
    if item == FLASH and room < len(name):
        return "Flash-Next 125B"
    summary = f"{title} · {use} · ~{size} GB"
    for label in (f"{summary} · {tag}", summary, f"{title} · {use}", title):
        if len(label) <= room:
            return label
    return title


def minutes(value):
    raw = str(value).strip()
    if raw.isascii() and raw.isdigit() and 1 <= int(raw) <= (2**53 - 1):
        return int(raw)
    raise ValueError("Enter a positive whole number of minutes.")


PRESETS = {
    "compact": (1, 16384, 4096),
    "standard": (1, 32768, 8192),
    "extended": (1, 65536, 16384),
    "parallel": (2, 32768, 8192),
    "max-quality": (1, 65536, 24576),
    "balanced": (3, 131072, 24576),
    "deep-context": (2, 262144, 32768),
    "ultra-context": (1, 524288, 32768),
    "agent-swarm": (5, 65536, 16384),
}
PARETO_PRESET_SPECS = {
    "max-quality": dict(kv_type="f16", subagents=0, spawn_depth=0, idle_timeout=15),
    "balanced": dict(kv_type="f8_e4m3", subagents=2, spawn_depth=1, idle_timeout=15),
    "deep-context": dict(kv_type="f8_e4m3", subagents=1, spawn_depth=1, idle_timeout=15),
    "ultra-context": dict(kv_type="q8_0/q4_0", subagents=0, spawn_depth=0, idle_timeout=15),
    "agent-swarm": dict(kv_type="f8_e4m3", subagents=4, spawn_depth=2, idle_timeout=15),
}
SETTING_NAMES = {
    "slots": "Concurrent slots",
    "instance_slots": "TEHarness leads",
    "context": "Context tokens",
    "output_limit": "Reply tokens",
    "timeout": "Turn seconds",
    "idle_timeout": "Idle minutes",
}
FINETUNE_NAMES = {
    "kv_pool": "KV pool",
    "kv_type": "KV precision",
    "ram_kv_cache_gib": "RAM KV cache",
    "engram": "Engram",
    "engine": "Engine",
    "subagents": "Subagents",
    "depth": "Depth",
    "spawn_depth": "Spawn depth",
    "parent_comp": "Parent budget",
    "child_comp": "Worker budget",
}
INT_FINETUNE_BOUNDS = {
    "kv_pool": (0, 2**53 - 1),
    "subagents": (0, 64),
    "depth": (0, 16),
    "spawn_depth": (0, 8),
    "parent_comp": (0, 2**53 - 1),
    "child_comp": (0, 2**53 - 1),
}
TIMERS = ("timeout", "idle_timeout")
TOKENS = ("context", "output_limit", "kv_pool", "parent_comp", "child_comp")


def preset_settings(name):
    slots, context, output = PRESETS[name]
    extra = PARETO_PRESET_SPECS.get(name)
    if not extra:
        return dict(slots=slots, instance_slots=slots, context=context,
                    output_limit=output, timeout=0, idle_timeout=0)
    base = dict(
        slots=slots,
        instance_slots=1,
        context=context,
        output_limit=output,
        timeout=0,
        idle_timeout=extra["idle_timeout"],
    )
    if extra.get("kv_type") and extra["kv_type"] != "auto":
        base["kv_type"] = extra["kv_type"]
    if extra.get("subagents"):
        base["subagents"] = extra["subagents"]
    if extra.get("spawn_depth"):
        base["spawn_depth"] = extra["spawn_depth"]
    return base


def core_settings(settings):
    """Return the exact 6-field client capacity dictionary."""
    checked = checked_settings(settings)
    return {k: checked[k] for k in SETTING_NAMES}


def checked_settings(settings):
    """Use exactly representable whole numbers and closed enums across browser, Python and clients."""
    if not isinstance(settings, dict):
        raise ValueError("Rental settings are incomplete. Choose a preset or save a new setup.")
    missing = set(SETTING_NAMES) - set(settings)
    unknown = set(settings) - set(SETTING_NAMES) - set(FINETUNE_NAMES)
    if missing or unknown:
        raise ValueError("Rental settings are incomplete. Choose a preset or save a new setup.")
    out = {}
    for key in SETTING_NAMES:
        value = settings[key]
        if type(value) is not int or not (0 if key in TIMERS else 1) <= value <= 2**53 - 1:
            raise ValueError("Invalid rental setting for " + SETTING_NAMES[key] + ".")
        out[key] = value
    for key, (lo, hi) in INT_FINETUNE_BOUNDS.items():
        if key not in settings:
            continue
        value = settings[key]
        if type(value) is not int or not lo <= value <= hi:
            raise ValueError("Invalid rental setting for " + FINETUNE_NAMES[key] + ".")
        if value > 0:
            out[key] = value
    if "kv_type" in settings:
        val = settings["kv_type"]
        if not isinstance(val, str) or val not in KV_TYPES:
            raise ValueError("Invalid rental setting for KV precision.")
        if val != "auto":
            out["kv_type"] = val
    if "engram" in settings:
        val = settings["engram"]
        if not isinstance(val, str) or val not in ENGRAM_MODES:
            raise ValueError("Invalid rental setting for Engram.")
        if val != "auto":
            out["engram"] = val
    if "engine" in settings:
        val = settings["engine"]
        if not isinstance(val, str) or val not in ENGINE_LABELS:
            raise ValueError("Invalid rental setting for Engine.")
        out["engine"] = val
    if "ram_kv_cache_gib" in settings:
        val = settings["ram_kv_cache_gib"]
        if val in (None, "auto", -1):
            pass
        elif type(val) is int and 0 <= val <= 512:
            out["ram_kv_cache_gib"] = val
        else:
            raise ValueError("Invalid rental setting for RAM KV cache.")
    return out


def setting_value(key, raw):
    label = SETTING_NAMES.get(key) or FINETUNE_NAMES.get(key) or key
    text = str(raw).strip().lower()
    if key == "kv_type":
        aliases = {"fp16": "f16", "fp8": "f8_e4m3", "k8/v4": "q8_0/q4_0", "k8v4": "q8_0/q4_0"}
        norm = aliases.get(text, text)
        if norm in KV_TYPES:
            return norm
        raise ValueError("Choose an approved KV precision: " + ", ".join(KV_TYPES) + ".")
    if key == "engram":
        if text in ENGRAM_MODES:
            return text
        raise ValueError("Choose auto, cpu or gpu for Engram.")
    if key == "ram_kv_cache_gib":
        if text == "auto":
            return -1
        if text in ("off", "none"):
            return 0
        m = re.fullmatch(r"([0-9]{1,7})(?:\s*(g|gb|gib|m|mb|mib))?", text)
        if m:
            num = int(m.group(1))
            unit_s = m.group(2) or "g"
            gib = int(round(num / 1024.0)) if unit_s.startswith("m") else num
            if 0 <= gib <= 512:
                return gib
        raise ValueError("RAM KV cache must be auto, 0 (off), or 1..512 GiB (e.g. 4, 8G, 4096M).")
    if (key in TIMERS or key in INT_FINETUNE_BOUNDS) and text in ("off", "none", "auto"):
        return 0
    unit = 1
    if key in TOKENS and text.endswith(("k", "m")):
        unit = 1024 if text.endswith("k") else 1024**2
        text = text[:-1]
    if re.fullmatch(r"[0-9]{1,16}(?:\.[0-9]+)?", text):
        if "." in text:
            if unit == 1:
                raise ValueError(f"{label} must be a whole number.")
            whole = round(float(text) * unit)
        else:
            whole = int(text) * unit
        lo, hi = INT_FINETUNE_BOUNDS.get(key, (0 if key in TIMERS else 1, 2**53 - 1))
        if lo <= whole <= hi:
            return whole
    tip = "0 turns this off." if (key in TIMERS or key in INT_FINETUNE_BOUNDS) else "Use a positive value."
    raise ValueError(f"{label} must be a whole number. {tip}")


def add_settings(parser):
    group = parser.add_argument_group("Model, preset and fine-tune settings")
    group.add_argument("--preset", choices=tuple(PRESETS), help="Starting preset for this rental")
    group.add_argument("--preset-id", default=None, help="Canonical GPU-scoped preset ID (from the ~7-preset catalog)")
    for key, help_text in zip(SETTING_NAMES, (
        "Concurrent model requests on this GPU",
        "Shared windows / TEHarness leads sharing this rental",
        "Tokens per window / slot, including the reply (e.g. 128K)",
        "Reply tokens per model call in TESolo or TEHarness (e.g. 24K)",
        "TESolo seconds per turn, 0 to turn off",
        "Release after this many idle minutes, 0 to turn off",
    )):
        flags = ["--" + key.replace("_", "-")]
        if key == "context":
            flags.append("--ctx")
        if key == "output_limit":
            flags.append("--limit")
        group.add_argument(*flags, type=lambda raw, name=key: setting_value(name, raw),
                           metavar="N", help=help_text)
    for key, help_text in (
        ("kv_pool", "Total unified KV cache token pool on llama.cpp (e.g. 256K or 1M)"),
        ("kv_type", "KV cache precision: auto, f16, f8_e4m3, q8_0, q8_0/q4_0, q4_0"),
        ("ram_kv_cache_gib", "Host RAM KV cache size in GiB: auto (default 4G capped by RAM), 0 (off), 2, 4, 8, 12, 16"),
        ("engram", "Engram / PLE weight placement on llama.cpp: auto, cpu, gpu"),
        ("subagents", "Concurrent subagents per window (0 for solo)"),
        ("depth", "Collective reasoning depth (0 for auto, or 1..16)"),
        ("spawn_depth", "Maximum subagent spawn nesting depth (0..8)"),
        ("parent_comp", "Parent context compaction threshold in tokens"),
        ("child_comp", "Subagent context compaction threshold in tokens"),
    ):
        group.add_argument(
            "--" + key.replace("_", "-"),
            type=lambda raw, name=key: setting_value(name, raw),
            metavar="VAL",
            help=help_text,
        )
    group.add_argument(
        "--ram-kv-cache-mib",
        dest="ram_kv_cache_gib",
        type=lambda raw: setting_value("ram_kv_cache_gib", str(raw).strip() + ("m" if str(raw).strip().isdigit() else "")),
        metavar="MIB",
        help="Host RAM KV cache size in MiB (alias for --ram-kv-cache-gib, e.g. 0, 4096, 8192)",
    )


def has_settings(args):
    return (getattr(args, "preset", None) is not None
            or getattr(args, "preset_id", None) is not None
            or any(getattr(args, key, None) is not None for key in (*SETTING_NAMES, *FINETUNE_NAMES)))


def _presets_catalog():
    try:
        if __package__:
            from . import tegpu_presets as tp
        else:
            import tegpu_presets as tp
        return tp
    except ImportError:
        return None


def resolve_preset_id(preset_id, *, model=None, vram=None, ram=None, instance_slots=1, gpu_label=""):
    if not preset_id:
        return None
    plist = nebius_presets_for(model, vram=vram, ram=ram, instance_slots=instance_slots, gpu_label=gpu_label) if model else []
    for p in plist:
        if p.get("id") == preset_id or p.get("short_id") == preset_id:
            return dict(p["settings"])
    if preset_id in PRESETS:
        return preset_settings(preset_id)
    return None


def runtime_settings(args, saved=None, *, model=None, vram=None, ram=None, gpu_label=""):
    if hasattr(args, "edited_settings"):
        return checked_settings(args.edited_settings)
    pid = getattr(args, "preset_id", None)
    name = getattr(args, "preset", None)
    resolved = resolve_preset_id(pid, model=model, vram=vram, ram=ram, gpu_label=gpu_label) if pid else None
    if resolved is not None:
        data = resolved
    elif name or saved is None:
        data = preset_settings(name or "standard")
    else:
        data = checked_settings(saved)
    for key in (*SETTING_NAMES, *FINETUNE_NAMES):
        if getattr(args, key, None) is not None:
            change_setting(data, key, getattr(args, key))
    return checked_settings(data)


def change_setting(data, key, value):
    # Keep the default link until the user chooses a different lead count.
    if key == "slots" and data.get("instance_slots") == data.get("slots") and not data.get("subagents"):
        data["instance_slots"] = value
    if key == "ram_kv_cache_gib":
        if value in (None, "auto", -1):
            data.pop(key, None)
        else:
            data[key] = int(value)
    elif key in INT_FINETUNE_BOUNDS and value == 0:
        data.pop(key, None)
    elif key in ("kv_type", "engram", "engine") and value == "auto":
        data.pop(key, None)
    else:
        data[key] = value
    if key == "context" and data.get("kv_pool", 0) and data["kv_pool"] < value:
        data["kv_pool"] = value


def _coerce_kv_for_model(model, preferred):
    allowed = kv_options_for_model(model)
    if preferred in allowed:
        return preferred
    for fallback in ("f8_e4m3", "q8_0", "q4_0", "f16", "auto"):
        if fallback in allowed:
            return fallback
    return "auto"


def valid_nebius_instance_slots(model, vram=None):
    eff_v = float(vram or max(48, min_vram(model) or 48))
    if model in MODELS and model_issue(model, int(eff_v)):
        return (1,)
    spec = MOE_OFFLOAD_SPECS.get(model)
    if spec and eff_v < spec[5]:
        return (1, 2, 3, 4) if eff_v >= 135 else (1, 2)
    base = estimate_model_need(model, dict(preset_settings("standard"), context=16384, output_limit=4096))
    runner = base["runner"]
    eff_cap = eff_v * 0.88 if runner == "vllm" else eff_v
    safe_free = eff_cap - max(10.0, eff_v * 0.08) - (base["vram_weights"] + base["vram_overhead"])
    if safe_free >= 36:
        return (1, 2, 3, 4, 6, 8)
    if safe_free >= 14:
        return (1, 2, 3, 4)
    if safe_free >= 4:
        return (1, 2)
    return (1,)


def _adapt_tp_settings(raw_s, model):
    """Convert tegpu_presets settings dict into tegpu_rent's validated checked_settings format."""
    if not isinstance(raw_s, dict):
        return checked_settings(preset_settings("standard"))
    ctx = int(raw_s.get("per_instance_ctx") or raw_s.get("ctx") or raw_s.get("context") or 65536)
    slots = max(1, int(raw_s.get("slots") or 1))
    inst = max(1, int(raw_s.get("instance_slots") or 1))
    out_lim = max(1, int(raw_s.get("output_limit") or 8192))
    idle = max(0, int(raw_s.get("idle_timeout") if raw_s.get("idle_timeout") is not None else 15))
    timeout = max(0, int(raw_s.get("timeout") or 0))
    cand = dict(
        slots=slots,
        instance_slots=inst,
        context=ctx,
        output_limit=out_lim,
        timeout=timeout,
        idle_timeout=idle,
    )
    kv_raw = str(raw_s.get("kv_type") or "auto").strip().lower()
    kv_norm = {"fp16": "f16", "h_q4_0": "q4_0"}.get(kv_raw, kv_raw)
    if kv_norm in KV_TYPES and kv_norm != "auto":
        cand["kv_type"] = kv_norm
    kv_pool = int(raw_s.get("kv_pool") or 0)
    eng_raw = str(raw_s.get("inference_engine") or raw_s.get("engine") or "").strip().lower()
    if eng_raw == "tesolo-v3" and model in TESOLO_V3_MODELS:
        cand["engine"] = "tesolo-v3"
    if (runner_for_model(model) == "llamacpp" or cand.get("engine") == "tesolo-v3") and kv_pool > ctx:
        cand["kv_pool"] = kv_pool
    engram_raw = str(raw_s.get("engram") or "auto").strip().lower()
    if engram_raw in ENGRAM_MODES and engram_raw != "auto":
        cand["engram"] = engram_raw
    sub = int(raw_s.get("subagents") or 0)
    if sub > 0:
        cand["subagents"] = min(64, sub)
    depth_s = str(raw_s.get("depth") or "").strip()
    if depth_s.isdigit() and 1 <= int(depth_s) <= 16:
        cand["depth"] = int(depth_s)
    spawn_d = int(raw_s.get("spawn_depth") or 0)
    if spawn_d > 0:
        cand["spawn_depth"] = min(8, spawn_d)
    p_comp = int(raw_s.get("parent_comp") or 0)
    if p_comp > 0:
        cand["parent_comp"] = p_comp
    c_comp = int(raw_s.get("child_comp") or 0)
    if c_comp > 0 and sub > 0:
        cand["child_comp"] = c_comp
    rk = raw_s.get("ram_kv_cache_gib")
    if type(rk) is int and 0 <= rk <= 512:
        cand["ram_kv_cache_gib"] = rk
    return checked_settings(cand)


def _adapt_tp_preset(tp_item, model):
    lbl = str(tp_item.get("short_label") or tp_item.get("name") or tp_item.get("short_id") or "Preset")
    is_def = bool(tp_item.get("recommended") or tp_item.get("is_default"))
    if is_def and "★" not in lbl:
        lbl = lbl + " ★"
    return {
        "id": tp_item["id"],
        "short_id": tp_item["short_id"],
        "card_id": tp_item.get("card_id", ""),
        "model_id": tp_item.get("model_id", model),
        "label": lbl,
        "short_label": tp_item.get("short_label", lbl),
        "short_goal": tp_item.get("short_goal", ""),
        "badge": tp_item.get("badge", ""),
        "recommended": is_def,
        "is_default": is_def,
        "best_for": tp_item.get("best_for", ""),
        "customizable": True,
        "engines": list(tp_item.get("engines") or []),
        "default_idle_min": int(tp_item.get("default_idle_min", 15)),
        "metrics": dict(tp_item.get("metrics") or {}),
        "engine_behavior": tp_item.get("engine_behavior", "safe"),
        "fit_level": tp_item.get("fit_level", "ok"),
        "confirm_word": tp_item.get("confirm_word", "RENT"),
        "headline": tp_item.get("headline", ""),
        "warnings": list(tp_item.get("warnings") or []),
        "advisories": list(tp_item.get("advisories") or []),
        "teq_advisory": tp_item.get("teq_advisory"),
        "settings": _adapt_tp_settings(tp_item.get("settings"), model),
    }


def evaluate_nebius_config(
    model,
    settings,
    *,
    vram=None,
    ram=None,
    gpu_label="",
    minutes_val=None,
    tier="on_demand",
    evict_30d_pct=-1.0,
    file_bytes=None,
    card_id="",
    vendor="",
    engine=None,
):
    """Single-source-of-truth physics & throughput evaluation (delegating to tegpu_presets when installed)."""
    cfg = checked_settings(settings)
    eff_vram = float(vram if (vram is not None and vram > 0) else max(48, min_vram(model) or 48))
    eff_ram = float(ram) if (ram is not None and ram > 0) else {
        16: 32.0, 24: 48.0, 32: 64.0, 48: 32.0, 80: 200.0, 96: 218.0, 141: 200.0, 180: 224.0, 270: 346.0,
    }.get(int(eff_vram), 160.0)
    fit = assess_fit(
        model, eff_vram, ram=eff_ram, settings=cfg,
        minutes_val=minutes_val, tier=tier, evict_30d_pct=evict_30d_pct, file_bytes=file_bytes,
    )
    est = estimate_model_need(model, cfg, file_bytes=file_bytes)
    tp = _presets_catalog()
    engine = engine or cfg.get("engine")
    if tp is not None and hasattr(tp, "evaluate_config"):
        tp_settings = dict(cfg, ctx=cfg["context"], per_instance_ctx=cfg["context"])
        if engine:
            tp_settings["inference_engine"] = engine
        if engine == "tesolo-v3":
            # Paged KV: one cache pool shared by every slot; context is each agent's own window.
            pool = int(cfg.get("kv_pool") or 0) or min(2097152, cfg["context"] * cfg["slots"])
            tp_settings.update(ctx=max(pool, cfg["context"]), kv_pool=max(pool, cfg["context"]))
        ev_tp = tp.evaluate_config(
            card_id or None,
            model,
            tp_settings,
            vram_gb=eff_vram,
            ram_gb=eff_ram,
            gpu_label=gpu_label,
            vendor=vendor or "rental",
            minutes_val=minutes_val,
            tier=tier,
            evict_30d_pct=evict_30d_pct,
            file_bytes=file_bytes,
        )
        mem = ev_tp["memory"]
        spd = ev_tp["speed"]
        warns_s = list(ev_tp.get("warnings") or [])
        hard_oom = ev_tp["fit_level"] in ("danger", "hard_block")
        crit_w = [w["message"] for w in warns_s if w.get("severity") in ("danger", "hard_block")]
        poss_w = [w["message"] for w in warns_s if w.get("severity") in ("warn", "info")]
        return {
            "fit": fit,
            "known": ev_tp["known"],
            "runner": ev_tp["engine"],
            "card_id": ev_tp["card_id"],
            "quant_short": ev_tp["quant"],
            "quant_total_gib": est["size_gb"] or mem["weights_gib"],
            "core_gib": round(mem["weights_gib"] + mem["overhead_gib"], 1),
            "kv_gib": mem["kv_gib"],
            "max_vram_gib": round(mem["vram_peak_gib"], 1),
            "vram_steady_gib": round(mem["vram_steady_gib"], 1),
            "vram_peak_gib": round(mem["vram_peak_gib"], 1),
            "vram_cap_gib": round(mem["vram_effective_cap_gib"], 1),
            "vram_pct": mem["vram_pct"],
            "host_ram_gib": round(mem["ram_gib"], 1),
            "ram_cap_gib": round(mem["ram_cap_gib"], 1),
            "ram_pct": mem["ram_pct"],
            "cache_ram_gib": round(float(mem.get("cache_ram_gib") or 0.0), 2),
            "ram_kv_cache_mib": int(mem.get("ram_kv_cache_mib") or 0),
            "quality_pct": ev_tp["quality_pct"],
            "solo_tps": spd["solo_tps"],
            "agg_tps": spd["agg_tps"],
            "agg_drops_from_peak": spd["agg_drops_from_peak"],
            "concurrent_inst_tps": spd["per_instance_tps"],
            "per_agent_tps": spd["per_slot_tps"],
            "per_instance_ctx": cfg["context"],
            "ctx_pool": ev_tp["settings"]["kv_pool"],
            "effective_pool": ev_tp["settings"]["kv_pool"],
            "slots": cfg["slots"],
            "instance_slots": cfg["instance_slots"],
            "subagents": int(cfg.get("subagents") or 0),
            "active_streams": max(1, cfg["instance_slots"] * (1 + int(cfg.get("subagents") or 0))),
            "output_limit": cfg["output_limit"],
            "idle_timeout": cfg["idle_timeout"],
            "hard_oom": hard_oom,
            "risk_level": ev_tp["risk_level"],
            "engine_behavior": ev_tp["engine_behavior"],
            "headline": ev_tp["headline"],
            "confirm_word": ev_tp["confirm_word"],
            "critical_warnings": crit_w,
            "possible_warnings": poss_w,
            "warnings_structured": warns_s,
            "advisories": list(ev_tp.get("advisories") or []),
            "teq_advisory": ev_tp.get("teq_advisory"),
        }
    bw = gpu_bandwidth_gbs(eff_vram, gpu_label)
    if model in MODEL_PERF:
        active_gib, base_q, quant_lbl = MODEL_PERF[model]
    elif file_bytes and file_bytes > 0:
        active_gib, base_q, quant_lbl = max(2.0, round(file_bytes / (1024.0**3), 1)), 98.0, "GGUF [file]"
    else:
        active_gib, base_q, quant_lbl = 8.0, 98.5, model_quant_short(model)
    kv_t = est["kv_type"]
    q_pct = max(85.0, min(100.0, round(base_q + KV_QUALITY_DELTA.get(kv_t, 0.0), 1)))
    ctx_penalty = max(0.62, 1.0 - 0.06 * math.log2(max(1.0, cfg["context"] / 32768.0))) if cfg["context"] > 32768 else 1.0
    kernel_ms = 2.8 if active_gib >= 6.0 else 2.4
    n_cpu_moe = int(fit.get("n_cpu_moe") or 0)
    if n_cpu_moe > 0 and model in MOE_OFFLOAD_SPECS:
        n_layers = MOE_OFFLOAD_SPECS[model][2]
        cpu_frac = n_cpu_moe / float(n_layers)
        # SLRU GPU cache absorbs ~35% of hot routed experts when enabled.
        eff_cpu_frac = cpu_frac * (0.65 if fit.get("moe_cache_mib", 0) >= 2048 else 1.0)
        gpu_active = active_gib * (1.0 - eff_cpu_frac * 0.90)
        cpu_active = active_gib * (eff_cpu_frac * 0.90)
        mem_ms = (gpu_active * 1000.0) / max(200.0, bw) + (cpu_active * 1000.0) / 220.0 + 4.0
    else:
        mem_ms = (active_gib * 1000.0) / max(200.0, bw)
    raw_tps = (1000.0 / (kernel_ms + mem_ms)) * ctx_penalty
    solo_tps = max(6, min(480, int(round(raw_tps))))
    inst_n = max(1, cfg["instance_slots"])
    sub_n = int(cfg.get("subagents") or 0)
    active_streams = max(1, inst_n * (1 + sub_n))
    batch_eff = 1.0 + 0.34 * math.log2(max(1, min(cfg["slots"], active_streams)))
    per_win_tps = max(4, int(round((solo_tps * batch_eff) / inst_n)))
    per_agent_tps = max(3, int(round((solo_tps * batch_eff) / active_streams)))
    eff_cap = fit["vram_effective_cap"] or eff_vram
    hard_oom = fit["level"] in ("block", "danger")
    risk_level = (
        "very_likely_crash" if hard_oom
        else "possible_crash" if fit["level"] == "warn"
        else "safe"
    )
    crit_w = [r for r in fit["reasons"] if hard_oom]
    poss_w = [r for r in fit["reasons"] if not hard_oom]
    return {
        "fit": fit,
        "known": est["known"],
        "runner": est["runner"],
        "quant_short": quant_lbl,
        "quant_total_gib": est["size_gb"] or fit["vram_weights"],
        "core_gib": round(fit["vram_weights"] + est["vram_overhead"], 1),
        "kv_gib": est["vram_kv"],
        "max_vram_gib": round(fit["vram_used"], 1),
        "vram_cap_gib": round(eff_cap, 1),
        "vram_pct": fit["vram_pct"],
        "host_ram_gib": round(fit["ram_used"], 1),
        "ram_cap_gib": round(eff_ram, 1),
        "ram_pct": fit["ram_pct"],
        "quality_pct": q_pct,
        "solo_tps": solo_tps,
        "concurrent_inst_tps": per_win_tps,
        "per_agent_tps": per_agent_tps,
        "per_instance_ctx": cfg["context"],
        "ctx_pool": est["effective_pool"],
        "effective_pool": est["effective_pool"],
        "slots": cfg["slots"],
        "instance_slots": inst_n,
        "subagents": sub_n,
        "active_streams": active_streams,
        "output_limit": cfg["output_limit"],
        "idle_timeout": cfg["idle_timeout"],
        "hard_oom": hard_oom,
        "risk_level": risk_level,
        "headline": fit["headline"],
        "critical_warnings": crit_w,
        "possible_warnings": poss_w,
    }


def nebius_presets_for(model, vram=None, ram=None, instance_slots=1, *, file_bytes=None, gpu_label="", card_id="", vendor=""):
    """Generate ~7 GPU-scoped quick-and-usable presets per model per card (delegating to tegpu_presets)."""
    inst = max(1, int(instance_slots or 1))
    eff_vram = float(vram if (vram is not None and vram > 0) else max(48, min_vram(model) or 48))
    eff_ram = float(ram) if (ram is not None and ram > 0) else {
        16: 32.0, 24: 48.0, 32: 64.0, 48: 64.0, 80: 200.0, 96: 218.0, 141: 200.0, 180: 224.0, 270: 346.0,
    }.get(int(eff_vram), 160.0)
    runner = runner_for_model(model)
    slug = re.sub(r"[^a-z0-9]+", "-", str(model or "model").lower()).strip("-")[:20]

    fast_kv = _coerce_kv_for_model(model, "f8_e4m3" if runner in ("llamacpp", "vllm") else "q8_0")
    deep_kv = _coerce_kv_for_model(model, "q8_0/q4_0" if runner == "llamacpp" else ("q4_0" if runner == "ollama" else "f8_e4m3"))
    qual_kv = _coerce_kv_for_model(model, "f8_e4m3" if model == GLM53_NVFP4 else "f16")

    def _fit_preset(pid, label, want_ctx, want_reply, kv_choice, want_sub, max_vram_pct, *, is_default=False, spawn_d=1):
        kv_use = kv_choice
        sub_cands = [s for s in sorted({want_sub, max(0, want_sub // 2), 1, 0}, reverse=True) if s <= want_sub]
        chosen_cfg = None
        for kv_try in ([kv_use] if kv_use == deep_kv else [kv_use, fast_kv, deep_kv]):
            for sub_n in sub_cands:
                slots_n = max(inst, inst * (1 + sub_n))
                ctx_cands = [c for c in reversed(CTX_STEPS) if c <= want_ctx] or [16384]
                for ctx_v in ctx_cands:
                    if runner == "llamacpp" and inst > 1:
                        pool_trials = sorted({ctx_v * inst, max(ctx_v, (ctx_v * inst) // 2), ctx_v}, reverse=True)
                    else:
                        pool_trials = [ctx_v]
                    for p_try in pool_trials:
                        rep_v = min(want_reply, max(4096, ctx_v // 2))
                        rep_v = max((r for r in REPLY_STEPS if r <= rep_v), default=4096)
                        cand = dict(
                            slots=slots_n,
                            instance_slots=inst,
                            context=ctx_v,
                            output_limit=rep_v,
                            timeout=0,
                            idle_timeout=15,
                        )
                        if kv_try != "auto":
                            cand["kv_type"] = kv_try
                        if runner == "llamacpp" and p_try > ctx_v:
                            cand["kv_pool"] = p_try
                        if sub_n > 0:
                            cand["subagents"] = sub_n
                            cand["spawn_depth"] = max(1, spawn_d)
                            cand["child_comp"] = max(8192, (ctx_v // 2 // 1024) * 1024)
                        cand["parent_comp"] = max(12288, (int(ctx_v * 0.80) // 1024) * 1024)
                        fit = assess_fit(model, eff_vram, ram=eff_ram, settings=cand, file_bytes=file_bytes)
                        if fit["level"] == "ok" and (not fit["known"] or fit["vram_pct"] <= max_vram_pct):
                            chosen_cfg = cand
                            break
                    if chosen_cfg is not None:
                        break
                if chosen_cfg is not None:
                    break
            if chosen_cfg is not None:
                break
        if chosen_cfg is None:
            chosen_cfg = dict(
                slots=inst, instance_slots=inst, context=32768, output_limit=8192,
                timeout=0, idle_timeout=15, parent_comp=24576,
            )
            if kv_use != "auto":
                chosen_cfg["kv_type"] = kv_use
        return {
            "id": f"{slug}-w{inst}-{pid}",
            "short_id": pid,
            "label": label,
            "is_default": is_default,
            "settings": checked_settings(chosen_cfg),
        }

    hi_vram = eff_vram >= 135
    tp = _presets_catalog()
    if tp is not None and hasattr(tp, "presets_for_card_model") and not file_bytes and tp.resolve_model(model) is not None:
        got = tp.presets_for_card_model(
            card_id or None,
            model,
            instance_slots=inst,
            vram_gb=float(vram) if (vram is not None and float(vram) > 0) else None,
            ram_gb=float(ram) if (ram is not None and float(ram) > 0) else None,
            gpu_label=gpu_label,
            vendor=vendor or "rental",
        )
        if got:
            adapted = []
            for item in got:
                entry = _adapt_tp_preset(item, model)
                raw_eng = str((item.get("settings") or {}).get("inference_engine") or "").strip().lower()
                if raw_eng and raw_eng != runner and model in MODELS:
                    # Defense-in-depth: rental images run the model's exact rental engine (ollama/llamacpp/vllm),
                    # never local/Colab-only engines such as tesolo-v3; refit safely onto `runner`.
                    safe_refit = _fit_preset(
                        entry["short_id"], entry["label"],
                        49152 if hi_vram else 24576, 8192, deep_kv,
                        1 if inst == 1 else 0, 78.0, spawn_d=1,
                    )
                    entry["settings"] = safe_refit["settings"]
                    entry["engines"] = [runner]
                adapted.append(entry)
            return adapted

    presets = [
        _fit_preset("balanced", "Balanced ★", 262144 if hi_vram else 131072, 24576, fast_kv, 2 if inst <= 2 else 1, 91.6, is_default=True, spawn_d=1),
        _fit_preset("solo-speed", "Solo Speed", 65536 if hi_vram else 32768, 16384, fast_kv, 0, 82.0, spawn_d=0),
        _fit_preset("max-quality", "Max Quality", 131072 if hi_vram else 65536, 32768, qual_kv, 0, 91.4, spawn_d=0),
        _fit_preset("deep-context", "Deep Context", 524288 if hi_vram else 262144, 32768, fast_kv, 1 if inst == 1 else 0, 91.8, spawn_d=1),
        _fit_preset("ultra-context", "Ultra Context", 1048576, 65536 if hi_vram else 32768, deep_kv, 0, 92.0, spawn_d=0),
        _fit_preset("agent-swarm", "Agent Swarm", 131072 if hi_vram else 65536, 16384, fast_kv, 6 if (hi_vram and inst == 1) else 4, 91.8, spawn_d=2),
        _fit_preset("low-vram-fast", "Low-VRAM Fast", 49152 if hi_vram else 24576, 8192, deep_kv, 1 if inst == 1 else 0, 75.0, spawn_d=1),
    ]
    return presets


def default_nebius_preset_for(model, vram=None, ram=None, instance_slots=1, *, file_bytes=None, gpu_label="", card_id="", vendor=""):
    plist = nebius_presets_for(
        model, vram=vram, ram=ram, instance_slots=instance_slots,
        file_bytes=file_bytes, gpu_label=gpu_label, card_id=card_id, vendor=vendor,
    )
    return next((p for p in plist if p.get("is_default")), plist[0])


def match_nebius_preset(data, model=None, vram=None, ram=None, *, file_bytes=None, gpu_label="", card_id="", vendor=""):
    try:
        cfg = checked_settings(data)
    except ValueError:
        return None
    if model:
        for p in nebius_presets_for(
            model, vram=vram, ram=ram, instance_slots=cfg["instance_slots"],
            file_bytes=file_bytes, gpu_label=gpu_label, card_id=card_id, vendor=vendor,
        ):
            if p["settings"] == cfg:
                return p
    return None


def preset_label(data, *, model=None, vram=None, ram=None, file_bytes=None):
    matched = match_nebius_preset(data, model=model, vram=vram, ram=ram, file_bytes=file_bytes)
    if matched is not None:
        return matched["label"].replace(" ★", "")
    return next((name.replace("-", " ").title() for name in PRESETS if data == preset_settings(name)), "Custom")


def setting_text(key, value):
    if key == "kv_type":
        return KV_SHORT.get(str(value), str(value))
    if key == "engram":
        return "GPU VRAM" if value == "gpu" else ("CPU RAM" if value == "cpu" else "Auto")
    if key == "ram_kv_cache_gib":
        if value in (None, -1, "auto"):
            return "Auto (4 GiB)"
        if int(value) == 0:
            return "0 GiB (Off)"
        return f"{int(value)} GiB"
    if key == "depth":
        return "Auto" if not value else f"Depth {value}"
    if key == "subagents":
        return "0 (Solo)" if not value else f"{value} workers"
    if key == "spawn_depth":
        return "0 (Off)" if not value else f"Depth {value}"
    if (key in TIMERS or key in ("kv_pool", "parent_comp", "child_comp")) and value == 0:
        return "Auto" if key in ("kv_pool", "parent_comp") else "Off"
    if key in TOKENS and type(value) is int and value > 0:
        if value >= 1048576 and value % 524288 == 0:
            return f"{value / 1048576:g}M"
        if value % 1024 == 0:
            return str(value // 1024) + "K"
    return str(value)


def plain_settings(args, *, model=None, vram=None, ram=None):
    draft = runtime_settings(args)
    all_keys = (*SETTING_NAMES, *FINETUNE_NAMES)
    all_labels = {**SETTING_NAMES, **FINETUNE_NAMES}
    while True:
        pareto = nebius_presets_for(model, vram=vram, ram=ram, instance_slots=draft["instance_slots"]) if model else []
        print("\n  Presets & Fine-tune · " + preset_label(draft, model=model, vram=vram, ram=ram))
        if pareto:
            letters = "abcdefg"[:len(pareto)]
            print("  GPU Quick Presets · " + " / ".join(f"[{ch}] {p['label']}" for ch, p in zip(letters, pareto)))
        print("  Named presets · " + " / ".join(PRESETS))
        for idx, key in enumerate(all_keys, 1):
            print(f"  [{idx}] {all_labels[key]} · {setting_text(key, draft.get(key, 0 if key in INT_FINETUNE_BOUNDS else 'auto'))}")
        print("  Turn timeout applies to TESolo. Idle releases the GPU. 0 turns a timer off.")
        choice = input("  Preset name/letter, setting number, Enter to save or Q to cancel: ").strip().lower()
        if not choice:
            args.edited_settings = checked_settings(draft)
            return
        if choice == "q":
            return
        if pareto and len(choice) == 1 and choice in "abcdefg"[:len(pareto)]:
            draft = dict(pareto["abcdefg".index(choice)]["settings"])
        elif choice in PRESETS:
            draft = preset_settings(choice)
        elif choice.isdigit() and 1 <= int(choice) <= len(all_keys):
            key = all_keys[int(choice) - 1]
            raw = input("  " + all_labels[key] + " or Enter to keep: ").strip()
            if raw:
                try:
                    change_setting(draft, key, setting_value(key, raw))
                except ValueError as exc:
                    print(" ", exc)
        else:
            print("  Choose a preset or setting number.")


def plan_for(row, duration, model, path, settings=None):
    preset = re.fullmatch(r"1gpu-(\d+)vcpu-(\d+)gb", row.preset)
    if not preset:
        raise ValueError("Could not identify this host's CPU and RAM. Refresh prices.")
    plan = dict(
        version=1,
        gpu=row.label,
        vram=row.vram,
        region=row.region,
        vcpu=int(preset[1]),
        ram=int(preset[2]),
        rate=row.total,
        minutes=minutes(duration),
    )
    if getattr(row, "tier", "on_demand") == "preemptible":
        plan["tier"] = "preemptible"
    if settings is not None:
        plan["settings"] = checked_settings(settings)
        if plan["settings"].get("engine") == "tesolo-v3":
            if path:
                raise ValueError("TESolo v3 runs the listed Qwen 4 release only. Nothing was rented.")
            tesolo_v3_gpu_check(row.label, row.vram)
            tesolo_v3_spec(model_tag(model))
    if path:
        if model not in (None, PERSONAL_MODEL):
            raise ValueError("Choose a listed release or one local GGUF file.")
        plan.update(model=model or "local-gguf", file=None)
    else:
        plan["model"] = model_tag(model)
        require_fit(plan["model"], row.vram)
    return plan


DESTINATIONS = {"api": "API", "solo": "TESolo", "harness": "TEHarness"}


def client_for(mode, settings=None):
    """Verify the selected program before the user confirms a paid rental."""
    print("  Open in", DESTINATIONS[mode])
    if mode == "api":
        return None
    if mode == "harness":
        if settings and any(settings[k] > 2**31 - 1 for k in ("context", "output_limit", "instance_slots")):
            raise ValueError("This TEHarness client accepts up to 2147483647 context tokens, "
                             "reply tokens and leads. Select another destination or adjust the preset.")
        print("  The GPU stays active while a lead is attached, until the last detach, Ctrl+C or auto-stop.")
    else:
        print("  Closing the window opened for this rental releases this GPU, unless a TEHarness lead\n"
              "  or another TESolo window is still attached.")
    if provider is not sys.modules[__name__]:
        return provider.rental_client(mode, settings=settings is not None)
    # The downloaded script is self-contained. Never import Python files
    # from Downloads or execute a command supplied by a website setup.
    path = Path.home() / ".local/bin/te-instance-manager"
    if not path.is_file() or not os.access(path, os.X_OK):
        candidate = shutil.which("te-instance-manager")
        if not candidate or not os.path.isabs(candidate):
            raise ValueError("Install Instance Manager or choose --open api. No GPU requested.")
        path = Path(candidate)
    if path.parent.resolve() == Path.cwd().resolve() and path.parent != Path.home()/".local/bin":
        raise ValueError("Use an installed Instance Manager outside this folder or choose --open api.")
    prefix = [str(path), "managed"]
    try:
        extra = ["--rental-settings"] if settings is not None else []
        check = subprocess.run([*prefix, "check", "--open", mode, "--json", *extra],
                               stdin=subprocess.DEVNULL, capture_output=True, timeout=40, check=True)
        if json.loads(check.stdout) != {"ok": True, "open": mode}:
            raise ValueError()
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ValueError(f"Check Instance Manager and {DESTINATIONS[mode]} or use --open api. No GPU requested.") from None

    def start(endpoint, name, *, rental_id, gpu, expires, tools=True, rate=None, **options):
        row = dict(id=rental_id, endpoint_url=endpoint, gpu_id=gpu, model=name, expires=expires, tools=tools)
        meta_keys = ("provider", "region", "preset_id", "custom_modified", "tier", "vram_gb", "secure_cloud", "engine")
        setting_opts = {k: v for k, v in options.items() if k not in meta_keys}
        meta_opts = {k: v for k, v in options.items() if k in meta_keys and v is not None}
        if setting_opts:
            row.update(checked_settings(setting_opts))
        row.update(meta_opts)
        if rate is not None:
            row["rate"] = rate
        return subprocess.Popen([*prefix, "workspace", "--open", mode, "--route", json.dumps(row)])

    return start


def next_destination(mode):
    options = tuple(DESTINATIONS)
    return options[(options.index(mode) + 1) % len(options)]


def choose_plain(row, args, notice):
    if row is None:
        print("\n  Pre-configure setup · choose model & settings before picking a GPU")
    else:
        print("\n  Choose a model for", row.label, "·", row.region)
    print("  ToolsEnabled picks in recommended order · exact versions only")
    print("  Larger models size the SSD automatically (H200: 160 GiB · 80G+/B200: 224–352 GiB · B300: 288–448 GiB).")
    cfg = runtime_settings(args)
    row_vram = getattr(row, "vram", None) if row is not None else None
    ram_gib = host_ram_gib(row) if row is not None else None
    for key, item in zip(KEYS, OPTIONS):
        tag_note = ""
        if item in MODELS:
            if row_vram is not None:
                fit = assess_fit(item, row_vram, ram=ram_gib, settings=cfg)
                if fit["level"] == "danger":
                    tag_note = (
                        f"  [CPU SPILL · ~{fit['vram_used']:.0f}/{fit['vram_effective_cap']:.0f}G]"
                        if fit.get("runner") == "ollama"
                        else f"  [LIKELY OOM · ~{fit['vram_used']:.0f}/{fit['vram_effective_cap']:.0f}G]"
                    )
                elif fit["level"] == "warn":
                    tag_note = "  [TIGHT]"
            else:
                need = estimate_model_need(item, cfg)
                if need["known"]:
                    tag_note = f"  [est. ~{need['vram_used']:.0f}G VRAM · {need['min_gpu']}]"
        print(f"  [{key}] {model_label(item)}{tag_note}")
    while True:
        if notice:
            print(" ", notice)
        notice = ""
        mode = (
            ("    [O] Open " + DESTINATIONS[args.open])
            if hasattr(args, "open")
            else ""
        )
        print(f"  [M] Auto-stop {args.minutes} min{mode}    [S] Settings · {preset_label(runtime_settings(args))}")
        choice = input("  Model, U to upload a catalog copy, P for your own GGUF or Enter to go back: ").strip().upper()
        if choice in ("Q", ""):
            return None
        if choice == "M":
            try:
                args.minutes = minutes(input("  Minutes: "))
            except ValueError as exc:
                notice = str(exc)
        elif choice == "S":
            active_m = OPTIONS[0] if not MODELS else None
            plain_settings(args, model=active_m, vram=row_vram, ram=ram_gib)
        elif choice == "O" and hasattr(args, "open"):
            args.open = next_destination(args.open)
        elif choice == "10" and len(MODELS) == 10:
            return 9
        elif len(choice) == 1 and choice in KEYS:
            return KEYS.index(choice)
        else:
            notice = "Choose a listed option."


def pick_weights(row, args, chooser=None):
    model = args.model
    path = args.model_file
    if getattr(args, "personal_gguf", None):
        if model or path:
            raise ValueError("Choose only one model source.")
        return PERSONAL_MODEL, args.personal_gguf
    notice = ""
    cursor = None
    if model:
        model = model_tag(model)
        if row is not None:
            require_fit(model, row.vram, getattr(args, "open", "api"))
    while not model and not path:
        cursor = (
            chooser(row, args, cursor, notice)
            if chooser
            else choose_plain(row, args, notice)
        )
        if cursor is None:
            return None
        notice = ""
        item = OPTIONS[cursor]
        if item in (UPLOAD, PERSONAL):
            raw = input("  Path to a GGUF file or Enter to go back: ").strip()
            if raw:
                candidate = model_path(raw)
                if candidate.is_file() and candidate.suffix.lower() == ".gguf":
                    path = candidate
                    if item == PERSONAL:
                        model = PERSONAL_MODEL
                else:
                    notice = "Choose an existing GGUF file."
        elif item == TAG:
            tag = input("  Model tag or Enter to go back: ").strip()
            if tag:
                try:
                    model = model_tag(tag)
                except ValueError as exc:
                    notice = str(exc)
        else:
            model = item
        if model and row is not None:
            notice = model_issue(model, row.vram, getattr(args, "open", "api"))
            if notice:
                model = None
    return model, path


def get_setup(path=None):
    """Treat a saved setup strictly as data, even when the launcher itself is a script."""
    raw = SETUP_B64
    if path:
        if path.stat().st_size > 1024 * 1024:
            raise ValueError("Invalid setup. Choose your downloaded rental file.")
        src = path.read_text(encoding="utf-8")
        match = re.findall(r'^SETUP_B64 = "([A-Za-z0-9+/=]+)"$', src, re.M)
        if len(match) != 1:
            raise ValueError("Choose the launcher you downloaded from Managed API.")
        raw = match[0]
    if not raw:
        raise ValueError(
            "Choose a GPU at https://toolsenabled.ai/managed-api/ and use the downloaded setup."
        )
    try:
        data = json.loads(base64.b64decode(raw, validate=True).decode())
    except (UnicodeError, ValueError):
        raise ValueError("The rental setup is unreadable.") from None
    if (
        not isinstance(data, dict)
        or data.get("version") != 1
        or not re.fullmatch(r"[A-Za-z0-9 .+()_-]{1,55}", str(data.get("gpu", "")))
        or not re.fullmatch(r"[a-z]{2}-[a-z]+[0-9]+", str(data.get("region", "")))
        or any(
            type(data.get(k)) is not int or data[k] < 1
            for k in ("vcpu", "ram", "vram", "minutes")
        )
        or data["minutes"] > 2**53 - 1
        or type(data.get("rate")) not in (float, int)
        or not 0 < data["rate"] < math.inf
        or ("tier" in data and data["tier"] not in ("on_demand", "preemptible"))
    ):
        raise ValueError("The selected configuration is incomplete.")
    if "settings" in data:
        data["settings"] = checked_settings(data["settings"])
    if data.get("model") in ("local-gguf", PERSONAL_MODEL):
        f = data.get("file")
        if (
            not isinstance(f, dict)
            or not isinstance(f.get("name"), str)
            or not re.fullmatch(r"[^/\\:\x00-\x1f\x7f]+\.gguf", f["name"], re.I)
            or not f["name"].isprintable() or len(os.fsencode(f["name"])) > 255
            or type(f.get("bytes")) is not int
            or not 24 <= f["bytes"] < 100 * 1024**3
            or not isinstance(f.get("sample"), str)
            or not re.fullmatch("[0-9a-f]{64}", f["sample"])
            or ("sha256" in f and (not isinstance(f["sha256"], str) or not re.fullmatch("[0-9a-f]{64}", f["sha256"])))
            or set(f) - {"name", "bytes", "sample", "sha256"}
        ):
            raise ValueError("Invalid model file selection.")
        if data["model"] == PERSONAL_MODEL:
            personal_fit(f["bytes"], data["vram"])
    elif "file" in data:
        raise ValueError("Select a model or a GGUF file.")
    elif data.get("model") not in MODELS:
        data["model"] = model_tag(data.get("model"))
    require_fit(data["model"], data["vram"])
    return data


def model_path(raw):
    value = raw.strip()
    if value[:1] in ('"', "'") and value[-1:] == value[:1]:
        value = value[1:-1]
    return Path(value).expanduser()


def check_personal_gguf(stream, size):
    """Bound the GGUF v2/v3 metadata walk and verify tensor extents before renting.

    Only read container data. The model runtime determines architecture support.
    """
    invalid = "Choose a complete single-file GGUF v2 or v3 model with valid metadata and tensors."
    widths = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}
    header_end = min(size, 512 * 1024**2)

    def require(condition):
        if not condition:
            raise ValueError(invalid)

    def number(width):
        raw = stream.read(width)
        require(len(raw) == width and stream.tell() <= header_end)
        return int.from_bytes(raw, "little")

    def skip(length):
        require(stream.tell() + length <= header_end)
        stream.seek(length, 1)

    def text(limit):
        length = number(8)
        require(0 < length <= limit and stream.tell() + length <= header_end)
        value = stream.read(length)
        require(len(value) == length and b"\x00" not in value)
        return value

    def skip_value(kind):
        if kind in widths:
            skip(widths[kind])
        elif kind == 8:
            skip(number(8))
        elif kind == 9:
            member, count = number(4), number(8)
            if member == 8:
                require(count <= 4_000_000)
                for _ in range(count):
                    skip(number(8))
            else:
                require(member in widths)
                skip(widths[member] * count)
        else:
            raise ValueError(invalid)

    stream.seek(0)
    require(stream.read(4) == b"GGUF" and number(4) in (2, 3))
    tensors, metadata = number(8), number(8)
    require(0 < tensors <= 500_000 and 0 < metadata <= 65_536)
    alignment, keys = 32, set()
    for _ in range(metadata):
        key, kind = text(65535), number(4)
        require(key not in keys and key.isascii())
        keys.add(key)
        if key == b"general.architecture":
            require(kind == 8 and re.fullmatch(rb"[A-Za-z0-9][A-Za-z0-9._-]*", text(128)))
        elif key == b"general.alignment":
            require(kind == 4)
            alignment = number(4)
            require(8 <= alignment <= 65536 and not alignment & (alignment - 1))
        elif key == b"general.type":
            require(kind == 8 and text(32) == b"model")
        elif key in (b"split.count", b"split.no"):
            require(kind in (0, 2, 4, 10) and number(widths[kind]) == int(key == b"split.count"))
        elif key.startswith(b"adapter."):
            raise ValueError(invalid)
        else:
            skip_value(kind)
    require(b"general.architecture" in keys)

    # (values per block, bytes per block) for common scalar and quantized tensors.
    blocks = {
        0:(1,4), 1:(1,2), 2:(32,18), 3:(32,20), 6:(32,22), 7:(32,24),
        8:(32,34), 9:(32,36), 10:(256,84), 11:(256,110), 12:(256,144),
        13:(256,176), 14:(256,210), 15:(256,292), 16:(256,66), 17:(256,74),
        18:(256,98), 19:(256,50), 20:(32,18), 21:(256,110), 22:(256,82),
        23:(256,136), 24:(1,1), 25:(1,2), 26:(1,4), 27:(1,8), 28:(1,8),
        29:(256,56), 30:(1,2), 34:(256,54), 35:(256,66), 39:(32,17),
        40:(64,36), 41:(128,18), 42:(128,34), 43:(1,1),
    }
    names, spans = set(), []
    for _ in range(tensors):
        name, dims = text(64), number(4)
        require(name not in names and 1 <= dims <= 4)
        names.add(name)
        shape = [number(8) for _ in range(dims)]
        fmt, offset = number(4), number(8)
        require(fmt in blocks and all(shape) and offset % alignment == 0)
        unit, width = blocks[fmt]
        require(shape[0] % unit == 0)
        spans.append((offset, math.prod(shape) // unit * width))
    start = (stream.tell() + alignment - 1) // alignment * alignment
    end = 0
    for offset, length in sorted(spans):
        require(offset >= end and start + offset + length <= size)
        end = offset + length


def file_identity(stream):
    info = os.fstat(stream.fileno())
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def checked_model(plan, location, override):
    if "file" not in plan:
        if override:
            raise ValueError(
                "This setup uses a listed model. Choose Use a local copy on the website."
            )
        return None
    # A direct terminal selection has a path and no prior browser sample.
    personal = plan["model"] == PERSONAL_MODEL
    if not personal and plan["model"] != "local-gguf":
        raise ValueError("Choose exactly one model source.")
    flag = "--personal-gguf" if personal else "--model-file"
    wanted = plan["file"]
    if not wanted and not override:
        raise ValueError("Choose a GGUF file first.")
    candidate = override.expanduser() if override else (location / wanted["name"])
    if not candidate.is_file() and not override and sys.stdin.isatty():
        print("  Selected model:", display(wanted["name"]))
        candidate = model_path(input("  Full path to this GGUF file: "))
    message = f"Choose the original GGUF file with {flag} PATH."
    if (candidate.suffix.lower() != ".gguf" or not candidate.name.isprintable()
            or "\\" in candidate.name or ":" in candidate.name
            or re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", str(candidate))):
        raise ValueError(message)
    try:
        if not stat.S_ISREG(candidate.lstat().st_mode):
            raise ValueError(message)
        fd = os.open(candidate, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise ValueError(message) from None
    stream = os.fdopen(fd, "rb")
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError(message)
        identity = file_identity(stream)
        size = identity[2]
        if personal:
            personal_fit(size, plan["vram"])
        head = stream.read(65536)
        stream.seek(max(0, size - 65536))
        sample = hashlib.sha256(head + stream.read(65536)).hexdigest()
        if wanted and (size != wanted["bytes"] or sample != wanted["sample"]):
            raise ValueError(
                "This is a different file. Check the original model before renting."
            )
        if (
            size < 24
            or size >= 100 * 1024**3
            or head[:4] != b"GGUF"
            or int.from_bytes(head[4:8], "little") not in (2, 3)
            or not int.from_bytes(head[8:16], "little")
        ):
            raise ValueError(
                "Choose a GGUF v2 or v3 model smaller than the 100 GiB disk."
            )
        if personal:
            check_personal_gguf(stream, size)
        print("  Verifying the local weights before any charge…", flush=True)
        stream.seek(0)
        digest = hashlib.sha256()
        remaining = size
        while remaining:
            chunk = stream.read(min(remaining, 4 * 1024**2))
            if not chunk:
                raise ValueError("The selected GGUF changed while being checked.")
            digest.update(chunk)
            remaining -= len(chunk)
        stream.seek(0)
        actual = digest.hexdigest()
        if file_identity(stream) != identity or (wanted and wanted.get("sha256", actual) != actual):
            raise ValueError("The selected GGUF changed. Check the original model before renting.")
        plan["file"] = dict(name=candidate.name, bytes=size, sample=sample, sha256=actual)
        stream.checked_identity = identity
        if personal:
            return stream, size, "sha256:" + actual
        for tag, (_, expected, count) in PINS.items():
            if actual == expected and size == count and disk_size(tag) == 100:
                plan["model"] = tag
                return stream, size, "sha256:" + expected
        raise ValueError("Unrecognized GGUF. Select an exact catalog copy or use the model list.")
    except BaseException:
        stream.close()
        raise


def matching(row, plan):
    return (
        row.label == plan["gpu"]
        and row.region == plan["region"]
        and row.vram == plan["vram"]
        and row.count > 0
        and getattr(row, "tier", "on_demand") == plan.get("tier", "on_demand")
        and row.preset == "1gpu-{}vcpu-{}gb".format(plan["vcpu"], plan["ram"])
    )


def _plan_fit(plan, row=None):
    file_bytes = (plan.get("file") or {}).get("bytes") if isinstance(plan.get("file"), dict) else None
    evict = getattr(row, "evict_30d_pct", -1.0) if row is not None else -1.0
    return assess_fit(
        plan.get("model"),
        plan.get("vram", 0),
        ram=plan.get("ram"),
        settings=plan.get("settings"),
        minutes_val=plan.get("minutes"),
        tier=plan.get("tier", "on_demand"),
        evict_30d_pct=evict,
        file_bytes=file_bytes,
    )


def summary(plan, rate=None, *, row=None):
    print("\n  ToolsEnabled  ·  Instance Manager")
    tier_label = (
        "Preemptible (Spot)"
        if plan.get("tier") == "preemptible"
        else "On-Demand"
    )
    print(f"  {plan['gpu']} · {plan['vram']} GB · {plan['region']} · {plan['vcpu']} vCPU · {plan['ram']} GB RAM · {tier_label}")
    if plan.get("tier") == "preemptible":
        print("  Interruptible · 60 s eviction notice · price-capped below On-Demand · cleaned up on stop")
    print(
        "  Model:", display(plan["file"]["name"] if "file" in plan else plan["model"])
    )
    if plan["model"] == PERSONAL_MODEL:
        print("  Personal GGUF · unreviewed. Use weights you trust. Runtime compatibility can vary.")
        print("  Upload goes to your GPU over the private tunnel. The runtime can access the network.")
        if plan["file"].get("sha256"):
            print("  SHA-256", plan["file"]["sha256"])
        print("  Setup time is billed even if this model cannot load.")
    if "settings" in plan:
        data = checked_settings(plan["settings"])
        slots = "slot" if data["slots"] == 1 else "slots"
        leads = "lead" if data["instance_slots"] == 1 else "leads"
        p_lbl = preset_label(data, model=plan.get("model"), vram=plan.get("vram"), ram=plan.get("ram"))
        pool_note = f" ({setting_text('kv_pool', data['kv_pool'])} KV pool)" if data.get("kv_pool", 0) > data["context"] else ""
        kv_note = f" · KV {setting_text('kv_type', data['kv_type'])}" if data.get("kv_type") else ""
        eng_note = f" · Engram {setting_text('engram', data['engram'])}" if data.get("engram") else ""
        print(f"  {p_lbl} · {data['slots']} concurrent {slots} · {data['context']:,} tokens per slot{pool_note}{kv_note}{eng_note}")
        workers_note = f" · {data['subagents']} workers/window" if data.get("subagents") else ""
        depth_note = f" · depth {data['depth']}" if data.get("depth") else ""
        print(f"  Chat · {data['output_limit']:,} reply tokens · {data['instance_slots']} TEHarness {leads}{workers_note}{depth_note}")
        print("  TESolo turn timeout ·", str(data["timeout"]) + " s" if data["timeout"] else "Off")
        print("  Idle release ·", str(data["idle_timeout"]) + " min" if data["idle_timeout"] else "Off")
        if data["output_limit"] >= data["context"]:
            print("  Context includes your prompt. The full reply may not fit.")
    print("  Auto-stop after", plan["minutes"], "min · includes setup and model transfer")
    if rate is not None:
        print(
            f"  Current rate ${rate:.4f}/h · estimated ${rate * plan['minutes'] / 60:.2f} for this rental"
        )
        print(f"  Includes a {disk_size(plan['model'])} GiB SSD. Transfer and taxes are extra.")
    fit = _plan_fit(plan, row=row)
    if fit["memory_line"]:
        print("  Memory check ·", fit["memory_line"])
    if fit["level"] in ("danger", "block"):
        color = sys.stdout.isatty() and os.environ.get("TERM") != "dumb"
        red = "\033[1;31m" if color else ""
        rst = "\033[0m" if color else ""
        print(f"\n  {red}=================================================================={rst}")
        if fit.get("runner") == "ollama" and any("Ollama will move layers" in r for r in fit["reasons"]):
            print(f"  {red}[!!!] MEMORY WARNING — THIS SETUP DOES NOT FIT THE GPU; IT WILL RUN VERY SLOWLY [!!!]{rst}")
        else:
            print(f"  {red}[!!!] CRITICAL OOM / CRASH WARNING — MACHINE LIKELY TO CRASH [!!!]{rst}")
        for reason in fit["reasons"]:
            print(f"  {red}* {reason}{rst}")
        print(f"  {red}* You are STILL BILLED for VM & SSD time even if the model crashes.{rst}")
        if fit["fix_hint"]:
            print(f"  {red}* FIX: {fit['fix_hint']}{rst}")
        print(f"  {red}=================================================================={rst}\n")
    elif fit["level"] == "warn":
        color = sys.stdout.isatty() and os.environ.get("TERM") != "dumb"
        yel = "\033[1;33m" if color else ""
        rst = "\033[0m" if color else ""
        print(f"\n  {yel}[!] WARNING — CHECK BEFORE RENTING:{rst}")
        for reason in fit["reasons"]:
            print(f"  {yel}* {reason}{rst}")
        print()
    return fit


def select(items, label):
    if not items:
        raise ValueError(f"No available {label}. Review your Nebius project and quota.")
    if len(items) == 1:
        return items[0]
    print("\n  Select " + label)
    for idx, (name, _) in enumerate(items, 1):
        print(f"  {idx}. {display(name)}")
    answer = input("  Number or Enter to cancel: ").strip()
    if not answer.isdigit() or not 1 <= int(answer) <= len(items):
        raise ValueError("Selection canceled.")
    return items[int(answer) - 1]


def rental_rows(plan, project):
    require_fit(plan["model"], plan["vram"])
    read = provider.QuoteRead(
        disk_gib=disk_size(plan["model"]),
        tier=plan.get("tier", "on_demand"),
    )
    return provider.live_rows(project, plan["region"], read)


def offer(plan, project=None):
    print("  Checking live capacity and prices with your Nebius account…", flush=True)
    rows = rental_rows(plan, project)
    candidates = [r for r in rows if matching(r, plan)]
    if not candidates:
        raise ValueError(
            "This exact configuration is unavailable in your project. No GPU requested. Refresh the website for more options."
        )
    options = [
        (f"{r.project} · {r.platform} · {r.preset} · ${r.total:.4f}/h", r)
        for r in candidates
    ]
    return select(options, "project and platform")[1]


def subnet_choice(project, selected, headless=False):
    available = []
    for record in provider.items(provider.list_resources("vpc subnet", project)):
        m = record["metadata"]
        if m.get("parent_id") == project and m.get("id"):
            available.append((m.get("name", m["id"]) + " · " + m["id"], m["id"]))
    if selected:
        if not any(i[1] == selected for i in available):
            raise ValueError("The subnet does not belong to this project.")
        return selected
    if not available:
        print(
            "  A dedicated rental network and subnet will be created after confirmation."
        )
        return None
    if headless and len(available) > 1:
        raise ValueError("This project has several subnets. Choose one with --subnet. No GPU requested.")
    return select(available, "subnet")[1]


def runtime_spec(tag, upload=False, engine=None):
    if engine == "tesolo-v3" and not upload:
        return tesolo_v3_spec(tag)
    if tag in NATIVE_RELEASES and not upload:
        rel = NATIVE_RELEASES[tag]
        spec = dict(tag=tag, revision=rel["revision"], files=rel["files"], image=rel["image"], upload=False)
        if rel.get("parser", "qwen3") != "qwen3":
            spec["parser"] = rel["parser"]
        return spec
    if tag in GGUF_RELEASES and not upload:
        rel = GGUF_RELEASES[tag]
        spec = dict(tag=tag, runner="llamacpp", repo=rel["repo"], subdir=rel["subdir"],
                    revision=rel["revision"], entry=rel["entry"], files=rel["files"],
                    image=rel["image"], upload=False)
        if rel.get("lazy_engram"):
            spec["lazy_engram"] = True
        return spec
    if tag not in PINS:
        raise ValueError("This release has no reviewed source.")
    return dict(tag=tag, pin=PINS[tag], image=IMAGE, upload=upload)


def personal_spec(plan, weights):
    """Construct the entire private runtime request here, never from a setup payload."""
    if plan.get("model") != PERSONAL_MODEL or not weights:
        raise ValueError("Select and verify the personal GGUF before renting.")
    stream, size, blob = weights
    digest = plan["file"].get("sha256")
    personal_fit(size, plan["vram"])
    if (not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest)
            or blob != "sha256:" + digest or size != plan["file"]["bytes"]
            or getattr(stream, "checked_identity", None) != file_identity(stream)):
        raise ValueError("The personal GGUF changed. Select it again before renting.")
    return dict(tag="personal-" + digest + ":latest", image=IMAGE, upload=True,
                personal=True, sha256=digest, bytes=size)


def init_vm(key, deadline, tag, upload=False, settings=None, *, vram=None):
    """Send only the selected release and its immutable file and runtime identifiers."""
    engine = (settings or {}).get("engine")
    return vm_config(key, deadline, runtime_spec(tag, upload, engine), settings, vram=vram)


TESOLO_V3_IMAGE = ""
TESOLO_V3_PUBLIC = {}
TESOLO_V3_UNAVAILABLE = (
    "TESolo v3 rentals need its checkpoint from your Google Drive FastCache, and this computer "
    "has none linked. Nothing was rented. Pick Ollama under Engine to rent now."
)


def tesolo_v3_gpu_check(gpu_label, vram=None):
    tp = _presets_catalog()
    card = tp.resolve_card(gpu_label=gpu_label or "", vram_gb=vram) if tp else {}
    if not card.get("tesolo_v3_supported", False):
        raise ValueError(f"TESolo v3 runs on RTX 40/50-series, L4, L40S and RTX PRO 6000 class GPUs, not "
                         f"{gpu_label or 'this GPU'}. Nothing was rented. Pick Ollama under Engine for this GPU.")


def tesolo_v3_spec(tag):
    """The rental's file list. Drive URLs carry no access; the token is sent later over the tunnel."""
    if tag not in TESOLO_V3_MODELS or not tesolo_v3_available():
        raise ValueError(TESOLO_V3_UNAVAILABLE)
    drive = teq_source.locate(teq_source.FILES)
    files = [dict(role=role, url=drive["urls"][role], file=rel.rsplit("/", 1)[-1], sha256=digest, bytes=size)
             for role, (rel, digest, size) in teq_source.FILES.items()]
    files += [dict(role=role, url=url, file=url.rsplit("/", 1)[-1], sha256=digest, bytes=size)
              for role, (url, digest, size) in TESOLO_V3_PUBLIC.items()]
    return dict(tag=tag, runner="tesolo-v3", image=TESOLO_V3_IMAGE, files=files, upload=False)


def tesolo_v3_settings(values, vram=None):
    cfg = {"slots": values["slots"], "context": values["context"], "kv_pool": max(values.get("kv_pool", 0), values["context"])}
    if values.get("kv_type") and values["kv_type"] != "auto":
        cfg["kv_type"] = values["kv_type"]
    if type(values.get("ram_kv_cache_gib")) is int and 0 <= values["ram_kv_cache_gib"] <= 512:
        cfg["ram_kv_cache_gib"] = values["ram_kv_cache_gib"]
    if vram:
        cfg["vram_gib"] = int(vram)
    return cfg


def tesolo_v3_token():
    """A short-lived Drive access token for the account holding the TESolo v3 files. Never printed."""
    if not tesolo_v3_available():
        raise ValueError(TESOLO_V3_UNAVAILABLE)
    return teq_source.token(teq_source.locate(teq_source.FILES)["account"])


def vm_config(key, deadline, spec, settings=None, *, vram=None):
    host_cfg = None
    if settings is not None:
        values = checked_settings(settings)
        if (values.get("engine") == "tesolo-v3") != (spec.get("runner") == "tesolo-v3"):
            raise ValueError("The engine changed. Review the setup again. Nothing was rented.")
        srv_ctx = (
            max(values["context"], values.get("kv_pool", 0))
            if spec.get("runner") == "llamacpp"
            else values["context"]
        )
        host_cfg = {"slots": values["slots"], "context": srv_ctx}
        if values.get("kv_type") and values["kv_type"] != "auto":
            host_cfg["kv_type"] = values["kv_type"]
        if spec.get("runner") == "llamacpp" and values.get("engram") == "gpu":
            host_cfg["engram"] = "gpu"
    if vram is not None and spec.get("runner") == "llamacpp" and spec.get("tag") in MOE_OFFLOAD_SPECS:
        fit = assess_fit(spec["tag"], vram, settings=settings)
        if fit.get("n_cpu_moe", 0) > 0:
            host_cfg = dict(host_cfg) if host_cfg is not None else {}
            host_cfg["n_cpu_moe"] = fit["n_cpu_moe"]
            if fit.get("moe_cache_mib", 0) > 0:
                host_cfg["moe_cache_mib"] = fit["moe_cache_mib"]
    if spec.get("runner") == "tesolo-v3":
        host_cfg = tesolo_v3_settings(checked_settings(settings), vram)
    if host_cfg is not None:
        spec = dict(spec, settings=host_cfg)

    def payload(name, data):
        compressed = gzip.compress(data.encode(), mtime=0)
        return dict(path="/opt/tegpu/" + name, permissions="0600", encoding="gz+b64",
                    content=base64.b64encode(compressed).decode())

    setup = (
        "set -e; left=$((" + str(int(deadline)) + " - $(date +%s))); "
        'if [ "$left" -le 0 ]; then /usr/sbin/poweroff; exit 0; fi; '
        'systemd-run --on-active="${left}s" --timer-property=AccuracySec=1s /usr/sbin/poweroff; '
        "nvidia-smi >/dev/null; "
        "if ! command -v docker >/dev/null; then export DEBIAN_FRONTEND=noninteractive; "
        "apt-get update; apt-get install -y --no-install-recommends docker.io; fi; "
        "nvidia-ctk runtime configure --runtime=docker; systemctl restart docker"
    )
    return "#cloud-config\n" + json.dumps(
        {
            "users": [
                {"name": "tegpu", "shell": "/bin/bash", "ssh_authorized_keys": [key]}
            ],
            "ssh_pwauth": False,
            "write_files": [
                payload("host.py", HOST_SOURCE),
                payload("release.json", json.dumps(spec, separators=(",", ":"))),
                *([payload("v3boot.py", V3_BOOT_SOURCE)] if spec.get("runner") == "tesolo-v3" else []),
            ],
            "runcmd": [
                ["bash", "-ec", setup],
                ["systemd-run", "--unit=tegpu-host", "/usr/bin/python3", "-I",
                 "/opt/tegpu/host.py", "/opt/tegpu/release.json"],
            ],
        }
    )


class ModelServiceError(ValueError):
    def __init__(self, status, path):
        self.status = status
        super().__init__(f"Model service returned HTTP {status} for {path}")


class UnsupportedToolCall(ValueError):
    pass


def call(port, path, body=None, *, timeout=90):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        data = json.dumps(body).encode() if body is not None else None
        client.request(
            "POST" if body is not None else "GET",
            path,
            body=data,
            headers={"Content-Type": "application/json"},
        )
        response = client.getresponse()
        if response.status != 200:
            raise ModelServiceError(response.status, path)
        # A bounded read can return a parseable prefix of an interrupted HTTP
        # response. Retry that connection, but never loop on a size limit.
        limit = 4 * 1024 * 1024
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("The model setup response exceeds the 4 MiB verification limit.")
        if response.length:
            raise ConnectionError("The model setup response ended early.")
        return json.loads(raw)
    finally:
        client.close()


def send_blob(port, weights):
    """Send weights over the encrypted connection to the customer's own VM."""
    stream, size, digest = weights
    identity = getattr(stream, "checked_identity", None)
    if identity is not None and file_identity(stream) != identity:
        raise ValueError("The model file changed before uploading.")
    stream.seek(0)
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=120)
    try:
        client.putrequest("POST", "/api/blobs/" + digest)
        client.putheader("Content-Type", "application/octet-stream")
        client.putheader("Content-Length", str(size))
        client.endheaders()
        sent = 0
        check = hashlib.sha256()
        last = -1
        while sent < size:
            part = stream.read(min(4 * 1024**2, size - sent))
            if not part:
                raise ValueError("The model file changed while uploading.")
            check.update(part)
            client.send(part)
            sent += len(part)
            percent = 100 * sent // size
            if last != percent:
                print(f"\r  Uploading to GPU · {percent:3}%", end="", flush=True)
                last = percent
        if "sha256:" + check.hexdigest() != digest or (identity is not None and file_identity(stream) != identity):
            raise ValueError("The model file changed while uploading.")
        if client.getresponse().status not in (200, 201):
            raise ValueError("The GPU could not verify the uploaded file.")
    finally:
        client.close()


def check_tools(port, name, *, thinking_off=False):
    """Ask for a harmless structured call. Nothing suggested by the model is executed."""
    probe = {
        "model": name, "stream": False, "temperature": 0, "max_tokens": 512,
        "messages": [{"role": "user", "content":
                      "Call read_project with folder equal to demo. Do not write prose."}],
        "tools": [{"type": "function", "function": {
            "name": "read_project", "description": "Inspect a sample project",
            "parameters": {"type": "object", "required": ["folder"],
                           "properties": {"folder": {"type": "string"}}},
        }}],
        "tool_choice": "auto",
    }
    if name == NANBEIGE or thinking_off:
        probe["chat_template_kwargs"] = {"enable_thinking": False}
        if thinking_off:
            probe["max_tokens"] = 1024
    elif name in (DS41_IQ3, DS41_IQ2, DS41_IQ1_M, DS41_IQ1_S):
        probe["max_tokens"] = 1024
        probe["chat_template_kwargs"] = {"enable_thinking": False}
    elif name in (GLM53_NVFP4, GLM53_IQ4):
        probe["max_tokens"] = 2048
        probe["chat_template_kwargs"] = {"reasoning_effort": "low"}
    result = call(port, "/v1/chat/completions", probe, timeout=180)
    try:
        tool, = result["choices"][0]["message"]["tool_calls"]
        function = tool["function"]
        args = json.loads(function["arguments"])
        if tool["type"] == "function" and function["name"] == "read_project" and args == {"folder": "demo"}:
            return
    except (IndexError, KeyError, ValueError, TypeError):
        pass
    raise UnsupportedToolCall("The model failed its tool-call check. No tool was executed.")


def check_manifest(entries, name, pin):
    if not any(m.get("name", "").casefold() == name.casefold()
               and m.get("digest") == pin[0] for m in entries):
        raise ValueError("Unexpected runtime manifest. Stopping this rental.")


def verify_personal_model(port, state, entries, spec, plan):
    """Require the selected model ID and exact GGUF source before exposing the tunnel."""
    name = spec["tag"]
    if not any(isinstance(row, dict) and row.get("id") == name for row in state.get("data", [])):
        raise ValueError("The selected personal model is unavailable on this GPU.")
    digests = [row.get("digest") for row in entries if isinstance(row, dict) and row.get("name") == name]
    if (len(digests) != 1 or not isinstance(digests[0], str)
            or not re.fullmatch("[0-9a-f]{64}", digests[0])
            or (plan.get("_manifest") is not None and digests[0] != plan["_manifest"])):
        raise ValueError("Unexpected personal model manifest. Stopping this rental.")
    details = call(port, "/api/show", {"model": name})
    source = re.findall(r"(?m)^FROM[ \t]+([^\r\n]+)", str(details.get("modelfile", "")))
    if source != ["/models/blobs/sha256-" + spec["sha256"]]:
        raise ValueError("The active GGUF does not match your file. Stopping this rental.")
    plan["_manifest"] = digests[0]


def personal_capabilities(port, name):
    """Verify ordinary chat independently. The tool probe never executes a tool."""
    request = {"model": name, "stream": False, "temperature": 0, "max_tokens": 256,
               "messages": [{"role": "user", "content": "Reply with OK."}]}
    result = call(port, "/v1/chat/completions", request, timeout=180)
    try:
        text = result["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        text = None
    if not isinstance(text, str) or not text.strip():
        raise ValueError("This personal GGUF did not return a chat reply. Try it as a private API.")
    try:
        check_tools(port, name)
    except (UnsupportedToolCall, ModelServiceError) as exc:
        if isinstance(exc, ModelServiceError) and exc.status not in (400, 422, 501):
            raise
        print("  Plain chat only · this GGUF did not pass the tool check. Tools are off.", flush=True)
        return False
    return True


def loaded_on_gpu(port, name):
    loaded = call(port, "/api/ps").get("models", [])
    return any(
        (m.get("model") or m.get("name", "")).lower() == name.lower()
        and int(m.get("size_vram", 0)) > 0
        for m in loaded
    )


def post_setup(port, path, data, content_type):
    """Hand setup bytes to the GPU over the encrypted tunnel. Nothing here is printed."""
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
    try:
        client.request("POST", path, body=data, headers={"Content-Type": content_type, "Content-Length": str(len(data))})
        status = client.getresponse().status
    finally:
        client.close()
    if status == 409:
        return False  # the GPU already moved past this step
    if status not in (200, 201, 204):
        raise ValueError("The GPU refused the setup step. Stopping this rental.")
    return True


def install_model(port, plan, weights, *, retry=False):
    name = plan["model"]
    personal = personal_spec(plan, weights) if name == PERSONAL_MODEL else None
    if personal:
        name = personal["tag"]
    v3 = (plan.get("settings") or {}).get("engine") == "tesolo-v3"
    stage = None
    sent = 0.0
    loading_since = None
    while True:
        try:
            state = call(port, "/v1/models", timeout=10)
        except (ConnectionError, http.client.HTTPException):
            if not (v3 and stage == "loading"):
                raise
            # The engine takes over port 11434 from the setup server while it loads.
            loading_since = loading_since or time.monotonic()
            if time.monotonic() - loading_since > 1200:
                raise ValueError("TESolo v3 did not finish loading in 20 minutes. Stopping this rental.")
            time.sleep(2)
            continue
        if "stage" not in state:
            break
        if state["stage"] == "failed":
            raise ValueError("Model setup failed. Verification or model startup did not complete.")
        if state["stage"] in ("boot", "credentials") and not v3:
            raise ValueError("Unexpected setup request.")
        if state["stage"] in ("boot", "credentials") and time.monotonic() - sent < 10:
            pass
        elif state["stage"] == "boot":
            if not plan.get("_v3_boot"):
                raise ValueError("Unexpected setup request.")
            post_setup(port, "/tegpu/boot", plan["_v3_boot"].encode(), "application/json")
            sent = time.monotonic()
        elif state["stage"] == "credentials":
            if stage != "credentials":
                print("  Giving the GPU a short-lived Drive access token over the encrypted tunnel…", flush=True)
                stage = "credentials"
            post_setup(port, "/tegpu/drive-token", tesolo_v3_token().encode(), "text/plain")
            sent = time.monotonic()
        elif state["stage"] == "upload":
            if not weights:
                raise ValueError("Unexpected upload request.")
            if personal and (state.get("sha256"), state.get("bytes")) != (personal["sha256"], personal["bytes"]):
                raise ValueError("The GPU requested a different upload. No file was sent.")
            send_blob(port, weights)
        elif stage != state["stage"]:
            stage = state["stage"]
            print("  " + {"weights": "Verifying the uploaded GGUF…" if personal else "Downloading and verifying weights on the GPU…",
                          "verifying": "Checking every downloaded file…",
                          "unpacking": "Unpacking TESolo v3…",
                          "loading": "Loading the model…",
                          "importing": "Importing your GGUF…",
                          "runtime": "Preparing the model runtime…"}.get(stage, "Starting…"),
                  flush=True)
        time.sleep(1)
    if retry and weights:
        print("  Your GPU already has this file. Resuming.", flush=True)
    is_hf_pinned = name in NATIVE_RELEASES or name in GGUF_RELEASES or v3
    if is_hf_pinned:
        if not any(item.get("id") == name for item in state.get("data", [])):
            raise ValueError("Unexpected active model.")
    else:
        entries = call(port, "/api/tags").get("models", [])
        if personal:
            verify_personal_model(port, state, entries, personal, plan)
        else:
            check_manifest(entries, name, PINS[name])
        if not (retry and loaded_on_gpu(port, name)):
            print("  Checking GPU memory…", flush=True)
            call(port, "/api/generate", {"model": name, "stream": False, "keep_alive": -1}, timeout=600)
            if not loaded_on_gpu(port, name):
                raise ValueError("The model did not load on the GPU.")
    if personal and plan.get("check_tools"):
        if "_tools" not in plan:
            plan["_tools"] = personal_capabilities(port, name)
    elif is_hf_pinned or plan.get("check_tools"):
        check_tools(port, name, thinking_off=v3)
    return name


def folder_for(name):
    if not re.fullmatch("tegpu-[0-9a-f]{24}", name):
        raise ValueError("Invalid rental ID.")
    folder = ROOT / name
    if folder.is_symlink() or not (folder / "lease.json").is_file():
        raise ValueError("Rental receipt not found on this computer.")
    record = provider.current(folder)
    if (
        not isinstance(record, dict)
        or record.get("name") != name
        or record.get("tag") != name[6:]
    ):
        raise ValueError("Receipt does not match this rental.")
    provider.PROFILE = record.get("profile")
    return folder


def remaining(record):
    return min(record["expires"] - time.time(), record["timer"] - time.monotonic())


def until_release(folder):
    """Wait for parent disconnect or expiration, independent of network calls in the UI."""
    disconnected = threading.Event()

    def read_parent():
        try:
            os.read(0, 1)
        finally:
            disconnected.set()

    threading.Thread(target=read_parent, daemon=True).start()
    record = provider.current(folder)
    (folder / "watch.ready").touch(exist_ok=False)
    while remaining(record) > 0:
        if disconnected.wait(min(2, max(0, remaining(record)))):
            break
        if provider.current(folder)["state"] == "released":
            return
    if (folder / "requested").exists():
        _owner(provider.current(folder)).reap(folder)


def arm_release(folder):
    """A pipe reports terminal loss even before a long model download finishes."""
    options = (
        {
            "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
            | subprocess.DETACHED_PROCESS
        }
        if os.name == "nt"
        else {"start_new_session": True}
    )
    script = Path(__file__).resolve()
    cmd = [sys.executable]
    if SETUP_B64:
        cmd.append("-I")
    with (folder / "release.log").open("xb") as log:
        guard = subprocess.Popen(
            cmd + [str(script), "--watch", folder.name],
            stdin=subprocess.PIPE,
            stdout=log,
            stderr=log,
            close_fds=True,
            **options,
        )
    for _ in range(160):
        if guard.poll() is not None:
            break
        if (folder / "watch.ready").is_file():
            return guard
        time.sleep(0.05)
    guard.stdin.close()
    raise ValueError("The release timer could not start. No GPU was requested.")


def still_running(record, guard):
    if remaining(record) <= 0:
        raise ValueError("The selected rental time has elapsed.")
    if guard.poll() is not None:
        raise ValueError("The release timer exited early. Releasing the GPU.")
    if provider.current(ROOT / record["name"])["state"] in ("released", "releasing"):
        raise ValueError("This rental has ended.")


def connection(folder, address, record, guard, port, open_tunnel):
    proc = None
    try:
        while True:
            still_running(record, guard)
            if proc is None or proc.poll() is not None:
                proc = open_tunnel(folder, address, port)
                time.sleep(2)
            if proc.poll() is None:
                try:
                    ready = call(port, "/v1/models", timeout=5)
                    if ready and proc.poll() is None:
                        return proc
                except (OSError, http.client.HTTPException, ModelServiceError,
                        json.JSONDecodeError, UnicodeDecodeError):
                    pass
            time.sleep(2)
    except BaseException:
        close_tunnel(proc)
        raise


def close_tunnel(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=7)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def running_vm(folder, record, guard):
    interrupted = False
    last_wait_state = None
    while True:
        still_running(record, guard)
        try:
            vm = provider.exact_vm(record)
        except provider.CloudReadUnavailable:
            if not interrupted:
                print("  Retrying the status check for the same rental…", flush=True)
            interrupted = True
            time.sleep(3)
            continue
        if not vm and record.get("id"):
            raise ValueError("The original GPU is no longer available.")
        if vm:
            raw_status = vm.get("status")
            status = raw_status if isinstance(raw_status, dict) else {}
            if not record.get("id"):
                with (folder / "release.lock").open("a") as lock:
                    provider.release_lock(lock)
                    still_running(record, guard)
                    record.update(id=vm["metadata"]["id"], state="allocated")
                    provider.save(folder, record)
            # Nebius CLI uses proto3 JSON (EmitDefaultValues=false), so a brand-new
            # instance can omit "status" or "state" while InstanceState is UNSPECIFIED (0),
            # or report reconciling=true while Create Instance is still in progress.
            state = str(status.get("state") or "").lower()
            reconciling = bool(status.get("reconciling"))
            if state in ("stopping", "failed", "error", "deleted", "deleting") or (
                state == "stopped" and (record.get("was_running") or not reconciling)
            ):
                if (
                    record.get("tier") == "preemptible"
                    and state in ("stopped", "stopping")
                    and record.get("was_running")
                ):
                    raise ValueError(
                        "This preemptible GPU was reclaimed by Nebius (60s preemption stop). Releasing the instance and boot disk so billing stops."
                    )
                raise ValueError("The provider reported that the GPU failed to start.")
            if state == "running":
                record["was_running"] = True
                interfaces = status.get("network_interfaces") or ()
                address = None
                for nic in interfaces:
                    if isinstance(nic, dict):
                        pub = nic.get("public_ip_address")
                        if isinstance(pub, dict) and pub.get("address"):
                            address = pub["address"]
                            break
                if address:
                    return address
            elif state and state != "unspecified" and state != last_wait_state:
                last_wait_state = state
                print(f"  Waiting for GPU ({state.upper()})…", flush=True)
        time.sleep(3)


def prepare_endpoint(
    folder, record, guard, port, plan, weights, *, retry=False, open_tunnel=None
):
    """Recover the setup of this same rental. No chat request passes through here."""
    if record.get("platform") == "vast":
        vast = _vast()
        open_tunnel = open_tunnel or vast.tunnel
        address = vast.wait_running(record, lambda: still_running(record, guard))
        vast.ensure_key(folder, record["id"], address, lambda: still_running(record, guard))
    else:
        address = running_vm(folder, record, guard)
    if not retry:
        print("  GPU allocated. Waiting for the private connection…", flush=True)
    while True:
        proc = connection(
            folder, address, record, guard, port, open_tunnel or provider.tunnel
        )
        try:
            name = install_model(port, plan, weights, retry=retry)
            still_running(record, guard)
            if proc.poll() is not None:
                raise ConnectionError("The private connection closed during setup.")
            return proc, name
        except (
            ConnectionError,
            TimeoutError,
            http.client.HTTPException,
            json.JSONDecodeError,
        ):
            close_tunnel(proc)
            still_running(record, guard)
            print(
                "\n  Model setup interrupted. Reconnecting to the same GPU…", flush=True
            )
            address = (_vast().wait_running(record, lambda: still_running(record, guard))
                       if record.get("platform") == "vast" else running_vm(folder, record, guard))
            retry = True
        except BaseException:
            close_tunnel(proc)
            raise


def restore_for_chat(folder, record, guard, port, plan, weights, client, relay=None):
    """Keep chat exit and rental expiry independent of a blocked reconnect."""
    finished = threading.Event()
    lock = threading.Lock()
    cancelled = False
    tunnel = error = None

    def open_tunnel(*args):
        nonlocal tunnel
        with lock:
            if cancelled:
                raise InterruptedError("Chat closed.")
            tunnel = _owner(record).tunnel(*args)
            return tunnel

    def recover():
        nonlocal error
        try:
            prepare_endpoint(
                folder,
                record,
                guard,
                port,
                plan,
                weights,
                retry=True,
                open_tunnel=open_tunnel,
            )
        except BaseException as exc:
            error = exc
        finally:
            finished.set()

    # Only the main thread owns the release. The worker may wait on a provider
    # read, so cancel its access to SSH before handing control back to rent().
    worker = threading.Thread(target=recover, daemon=True)
    worker.start()
    handed_off = False
    def finished_session():
        return ((client is not None and client.poll() is not None)
                or (relay is not None and relay.expired()))
    try:
        while not finished.wait(0.15):
            if finished_session():
                return None
            still_running(record, guard)
        if finished_session():
            return None
        if error is not None:
            raise error
        handed_off = True
        return tunnel
    finally:
        if not handed_off:
            with lock:
                cancelled = True
            close_tunnel(tunnel)


class IdleRelay:
    """Forward the local HTTP/1.1 tunnel and measure time between model requests."""

    @staticmethod
    def _idle_clock():
        # The GPU remains rented while a laptop sleeps. Pick one clock for the
        # whole lease so a resume or a wall-clock correction cannot reset it.
        boot = getattr(time, "CLOCK_BOOTTIME", None)
        if boot is not None:
            read = time.clock_gettime
            try:
                read(boot)
            except OSError:
                pass
            else:
                return lambda: read(boot)
        return time.monotonic

    def __init__(self, port, minutes, *, clock=None):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Invalid local tunnel port.")
        if type(minutes) is not int or not 0 <= minutes <= 2**53 - 1:
            raise ValueError("Invalid idle timeout.")
        self._target = port
        self._seconds = minutes * 60
        self._clock = self._idle_clock() if clock is None else clock
        self._idle_since = self._clock()
        self._active = 0
        self._lock = threading.Lock()
        self._ready = threading.Event()
        self._stop = threading.Event()
        self._failed = False
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        self._ready.wait()
        if self._failed:
            raise OSError("Could not start the local model relay.")

    def expired(self):
        if self._failed:
            raise OSError("The local model relay stopped.")
        with self._lock:
            return bool(self._seconds and not self._active
                        and self._clock() - self._idle_since >= self._seconds)

    def _activity(self, delta):
        with self._lock:
            self._active += delta
            if not self._active:
                self._idle_since = self._clock()

    def close(self):
        if self._thread.is_alive() and not self._stop.is_set():
            self._stop.set()
            # Wake accept without cancelling a connection just accepted by the OS.
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as wake:
                wake.settimeout(1)
                wake.connect_ex(("127.0.0.1", self.port))
        self._thread.join(timeout=3)
        if self._thread.is_alive():
            raise OSError("The local model relay did not stop.")

    def _run(self):
        try:
            asyncio.run(self._listen(), debug=False)
        except Exception:
            self._failed = True
        finally:
            self._ready.set()

    async def _listen(self):
        loop = asyncio.get_running_loop()
        self._writers = set()
        clients = {}

        def finished(task):
            clients.pop(task).close()

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
            if self.port == self._target:
                raise OSError("The local tunnel is not listening.")
            listener.setblocking(False)
            listener.listen()
            self._ready.set()
            try:
                while not self._stop.is_set():
                    client, _ = await loop.sock_accept(listener)
                    if self._stop.is_set():
                        client.close()
                        break
                    task = asyncio.create_task(self._client(client))
                    clients[task] = client
                    task.add_done_callback(finished)
            finally:
                for writer in self._writers:
                    writer.transport.abort()
                for task in clients:
                    task.cancel()
                await asyncio.gather(*clients, return_exceptions=True)

    class _Pending(deque):
        input_closed = False

    def _end_input(self, pending):
        if not pending.input_closed:
            pending.input_closed = True
            active = sum(busy for _, busy in pending)
            if active:
                self._activity(-active)

    async def _client(self, client):
        pending = self._Pending()
        pumps = []
        writers = []
        try:
            requests, replies = await asyncio.open_connection(sock=client)
            writers.append(replies)
            self._writers.add(replies)
            responses, tunnel = await asyncio.open_connection(
                "127.0.0.1", self._target, family=socket.AF_INET
            )
            writers.append(tunnel)
            self._writers.add(tunnel)
            pumps.append(asyncio.create_task(self._forward(requests, tunnel, pending, True)))
            pumps.append(asyncio.create_task(self._forward(responses, replies, pending, False)))
            await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
            if pending.input_closed:
                await asyncio.gather(pumps[1], return_exceptions=True)
        except OSError:
            pass  # The caller handles tunnel recovery. Never replay a request here.
        finally:
            for pump in pumps:
                pump.cancel()
            for writer in writers:
                writer.close()
            self._end_input(pending)
            await asyncio.gather(*pumps, *(w.wait_closed() for w in writers), return_exceptions=True)
            self._writers.difference_update(writers)

    @staticmethod
    def _work(method, target):
        # Discovery, health checks and CORS preflight can repeat even with no user.
        resource, _, query = target.partition(b"?")
        if method == b"GET":
            # Resuming a streamed response is work even before its next event.
            if not any(arg in (b"stream=true", b"stream=1") for arg in query.lower().split(b"&")):
                return False
        elif method not in (b"POST", b"PUT", b"PATCH", b"DELETE"):
            return False
        path = resource.rstrip(b"/").lower()
        if path in (b"/api/show", b"/api/tags", b"/api/ps", b"/api/version"):
            return False
        return path.rsplit(b"/", 1)[-1] not in (
            b"health", b"healthz", b"ready", b"readyz", b"livez", b"ping", b"metrics",
            b"models", b"heartbeat", b"status",
        )

    async def _forward(self, reader, writer, pending, request):
        # Run both directions concurrently so an upload, Expect: 100-continue or
        # a silent generation never blocks a response or hides a disconnect.
        while True:
            line = await reader.readline()
            if not line:
                if request and pending:
                    # A clean FIN can mean a client has only finished sending.
                    # Pass it on, release activity as for a disconnect, and
                    # drain any queued replies while the lease remains open.
                    writer.write_eof()
                    self._end_input(pending)
                return
            if request:
                method, target, _ = line.split()
                busy = self._work(method, target)
                pending.append((method, busy))
                if busy:
                    self._activity(1)
            else:
                status = int(line.split()[1])
                method, busy = pending[0]
            writer.write(line)
            chunked, length = await self._headers(reader, writer)
            if not request and status < 200:
                continue
            if request or (method != b"HEAD" and status not in (204, 304)):
                if chunked:
                    while True:
                        line = await reader.readline()
                        size = int(line.partition(b";")[0], 16)
                        writer.write(line)
                        if size == 0:
                            await self._headers(reader, writer)  # Trailers
                            break
                        await self._copy(reader, writer, size + 2)  # Includes CRLF.
                elif length is not None or not request:
                    await self._copy(reader, writer, length)
            if not request:
                pending.popleft()
                if pending.input_closed:
                    if not pending:
                        return
                elif busy:
                    self._activity(-1)

    @staticmethod
    async def _headers(reader, writer):
        chunked, length = False, None
        while True:
            line = await reader.readline()
            if not line:
                raise EOFError
            writer.write(line)
            await writer.drain()
            if line in (b"\r\n", b"\n"):
                return chunked, length
            name, _, value = line.partition(b":")
            if name.lower() == b"content-length":
                length = int(value)
            elif name.lower() == b"transfer-encoding":
                chunked = value.rsplit(b",", 1)[-1].strip().lower() == b"chunked"

    @staticmethod
    async def _copy(reader, writer, remaining):
        # A response without a length ends at EOF. Forward every available piece
        # immediately, even in the middle of an HTTP chunk or an SSE event.
        while remaining is None or remaining > 0:
            data = await reader.read(65536 if remaining is None else min(remaining, 65536))
            if not data:
                if remaining:
                    raise EOFError
                return
            writer.write(data)
            await writer.drain()
            if remaining is not None:
                remaining -= len(data)


def serve(folder, record, guard, plan, weights, start_client=None):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    client = relay = None
    settings = checked_settings(plan["settings"]) if "settings" in plan else {}
    plan = dict(plan, check_tools=bool(start_client))
    plan.pop("_tools", None)
    plan.pop("_manifest", None)
    proc, name = prepare_endpoint(folder, record, guard, port, plan, weights)
    try:
        still_running(record, guard)
        if settings.get("idle_timeout"):
            relay = IdleRelay(port, settings["idle_timeout"])
        endpoint = f"http://127.0.0.1:{relay.port if relay else port}/v1"
        print(f"  Ready · {endpoint}")
        print(f"  Model · {name}")
        if start_client:
            print("  Ctrl+C here stops the rental.", flush=True)
            is_vast_rec = record.get("platform") == "vast"
            matched_p = match_nebius_preset(settings, model=plan.get("model"), vram=plan.get("vram"), ram=plan.get("ram")) if settings else None
            meta = dict(
                provider="vast" if is_vast_rec else "nebius",
                region=record.get("region") or plan.get("region"),
                tier=record.get("tier") or plan.get("tier") or "on_demand",
                vram_gb=int(plan["vram"]) if type(plan.get("vram")) is int and plan["vram"] > 0 else None,
                secure_cloud=True if is_vast_rec else None,
                preset_id=matched_p["id"] if matched_p else plan.get("preset_id"),
                custom_modified=(matched_p is None) if settings else None,
                engine=runner_for_model(plan.get("model")),
            )
            client = start_client(endpoint, name, rental_id=record["name"],
                                  gpu=plan["gpu"] + (" (Vast)" if is_vast_rec else ""),
                                  expires=record["expires"],
                                  **({"rate": record["rate"]} if "rate" in record else {}),
                                  **settings,
                                  **{k: v for k, v in meta.items() if v is not None},
                                  **({"tools": False} if plan.get("_tools") is False else {}))
        else:
            print("  Press Ctrl+C here to stop and release.", flush=True)
        while remaining(record) > 0:
            if relay is not None and relay.expired():
                print("  Idle timeout reached. Releasing the GPU.", flush=True)
                return
            if client and client.poll() is not None:
                if client.returncode:
                    raise ValueError("The local chat client exited with an error.")
                return
            still_running(record, guard)
            if proc.poll() is not None:
                print(
                    "  Restoring the private connection to your current GPU…",
                    flush=True,
                )
                if client is not None or relay is not None:
                    proc = restore_for_chat(
                        folder, record, guard, port, plan, weights, client, relay
                    )
                    if proc is None:
                        continue
                else:
                    proc, _ = prepare_endpoint(
                        folder, record, guard, port, plan, weights, retry=True
                    )
                print("  Reconnected to the same endpoint.", flush=True)
            time.sleep(1)
    finally:
        try:
            close_tunnel(client)
        finally:
            try:
                if relay is not None:
                    relay.close()
            finally:
                close_tunnel(proc)




def _vast():
    if __package__:
        from . import tegpu_vast as vast
    else:
        import tegpu_vast as vast
    return vast


def _owner(record):
    """The provider that owns a saved rental: Vast for a Vast lease, otherwise Nebius."""
    return _vast() if record.get("platform") == "vast" else provider


def _host_rules_command(spec):
    import types
    host = types.ModuleType("tegpu_host_rules")
    exec(compile(HOST_SOURCE, "tegpu_host.py", "exec"), host.__dict__)
    return host.command(spec)


def _host_env(spec):
    """The Ollama settings the shared host rules would pass to a rental container."""
    args = _host_rules_command(spec)
    env = {}
    for flag, value in zip(args, args[1:]):
        if flag == "-e" and "=" in value:
            k, v = value.split("=", 1)
            if k.startswith("OLLAMA_") and k not in ("OLLAMA_HOST", "OLLAMA_MODELS", "OLLAMA_NOPRUNE"):
                env[k] = v
    return env


def _host_runtime_flags(spec):
    """Extract allowlisted container runtime flags (after spec['image']) from shared host rules."""
    args = _host_rules_command(spec)
    image = spec.get("image")
    if image in args:
        return list(args[args.index(image) + 1:])
    return []


def _apply_host_tuning(spec, settings, vram=None):
    host_cfg = None
    if spec.get("runner") == "tesolo-v3":
        return dict(spec, settings=tesolo_v3_settings(checked_settings(settings), vram))
    if settings is not None:
        values = checked_settings(settings)
        srv_ctx = (
            max(values["context"], values.get("kv_pool", 0))
            if spec.get("runner") == "llamacpp"
            else values["context"]
        )
        host_cfg = {"slots": values["slots"], "context": srv_ctx}
        if values.get("kv_type") and values["kv_type"] != "auto":
            host_cfg["kv_type"] = values["kv_type"]
        if spec.get("runner") == "llamacpp" and values.get("engram") == "gpu":
            host_cfg["engram"] = "gpu"
    if vram is not None and spec.get("runner") == "llamacpp" and spec.get("tag") in MOE_OFFLOAD_SPECS:
        fit = assess_fit(spec["tag"], vram, settings=settings)
        if fit.get("n_cpu_moe", 0) > 0:
            host_cfg = dict(host_cfg) if host_cfg is not None else {}
            host_cfg["n_cpu_moe"] = fit["n_cpu_moe"]
            if fit.get("moe_cache_mib", 0) > 0:
                host_cfg["moe_cache_mib"] = fit["moe_cache_mib"]
    if host_cfg is not None:
        return dict(spec, settings=host_cfg)
    return spec


def with_explicit_settings(plan):
    """Fill the GPU's default preset into a plan that has no settings, so the fit check describes
    exactly what the host runs. Without it a runtime picks its own context (Ollama chose 262,144
    tokens on a 48 GB GPU), which no memory check covered."""
    if "settings" in plan or plan.get("model") not in MODEL_PROFILES:
        return plan
    preset = default_nebius_preset_for(plan["model"], vram=plan.get("vram"), ram=plan.get("ram"))
    print(f"  No settings saved · using {preset['label'].replace(' ★', '')} for this GPU", flush=True)
    return dict(plan, settings=preset["settings"], preset_id=preset["id"])


def rent_vast(plan, row, weights, start_client=None):
    """One Vast.ai Secure Cloud rental (Ollama, llama.cpp GGUF, or vLLM), released like a Nebius rental."""
    vast = _vast()
    plan = with_explicit_settings(plan)
    settings = checked_settings(plan["settings"]) if "settings" in plan else None
    if weights is not None or plan["model"] == PERSONAL_MODEL or plan["model"] not in MODELS:
        raise ValueError("Vast.ai Secure Cloud launch supports the listed verified catalog models. No GPU requested.")
    if row.disk_gib != disk_size(plan["model"]):
        raise ValueError("Storage configuration changed. Review the live price again.")
    if not vast.is_vast(row) or vast.offer_id(row) is None:
        raise ValueError("Choose a listed Vast Secure Cloud offer. No GPU requested.")
    engine = (settings or {}).get("engine")
    if engine == "tesolo-v3":
        tesolo_v3_gpu_check(row.label, row.vram)
    spec = _apply_host_tuning(runtime_spec(plan["model"], engine=engine), settings, vram=row.vram)
    seconds = plan["minutes"] * 60
    if spec.get("runner") == "tesolo-v3":
        start = vast.onstart_for_spec(spec, deadline_seconds=seconds, boot_source=V3_BOOT_SOURCE)
        plan = dict(plan, _v3_boot=vast.v3_payload(spec, V3_BOOT_SOURCE)[0].decode())
    else:
        start = vast.onstart_for_spec(
            spec,
            env=_host_env(spec) if "pin" in spec else None,
            runtime_flags=_host_runtime_flags(spec) if ("pin" not in spec) else None,
            deadline_seconds=seconds,
        )
    tag = secrets.token_hex(12)
    name = "tegpu-" + tag
    folder = ROOT / name
    folder.mkdir(mode=0o700, parents=True)
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "tegpu", "-f", str(folder / "key")], check=True)
    record = {
        "platform": "vast", "provider": "vast", "secure_cloud": True,
        "project": row.project, "offer": vast.offer_id(row), "region": row.region,
        "disk_gib": row.disk_gib, "rate": row.total, "preset": row.preset, "tier": "on_demand",
        "name": name, "tag": tag, "profile": None, "state": "pending",
        "expires": time.time() + seconds, "timer": time.monotonic() + seconds,
    }
    if settings is not None:
        record["settings"] = settings
    key = (folder / "key.pub").read_text().strip()
    provider.save(folder, record)
    guard = arm_release(folder)
    print("  Rental ID", name, "· auto-stop armed", flush=True)
    try:
        still_running(record, guard)
        record["requested_at"] = time.time()
        provider.save(folder, record)
        (folder / "requested").touch(exist_ok=False)
        print("  Requesting GPU from Vast Secure Cloud…", flush=True)
        iid, rate = vast.create(record["offer"], image=spec["image"], start=start,
                                disk_gib=row.disk_gib, label=name, price=row.total,
                                minutes=plan["minutes"], purpose="model server " + str(plan["model"]))
        with (folder / "release.lock").open("a") as lock:
            provider.release_lock(lock)
            record.update(id=iid, state="allocated", rate=rate)
            provider.save(folder, record)
        vast.attach_key(iid, key)
        serve(folder, record, guard, plan, None, start_client)
    finally:
        if (folder / "requested").exists():
            print("\n  Releasing the rental and verifying removal…", flush=True)
            try:
                vast.release(folder)
                if provider.current(folder)["state"] != "released":
                    raise ValueError("Release still pending.")
            except BaseException:
                print("  RELEASE UNCONFIRMED. Check the Vast console now. Retry with --release " + name,
                      file=sys.stderr)
                raise
            finally:
                guard.stdin.close()
        else:
            guard.stdin.close()
        try:
            guard.wait(timeout=4)
        except subprocess.TimeoutExpired:
            pass


def rent(plan, row, subnet, weights, start_client=None):
    if getattr(row, "platform", "") == "vast":
        return rent_vast(plan, row, weights, start_client)
    plan = with_explicit_settings(plan)
    settings = checked_settings(plan["settings"]) if "settings" in plan else None
    require_fit(plan["model"], row.vram, "solo" if start_client else "api")
    if plan["model"] == PERSONAL_MODEL:
        personal_spec(plan, weights)
        personal_fit(weights[1], row.vram)
    if row.disk_gib != disk_size(plan["model"]):
        raise ValueError("Storage configuration changed. Review the live price again.")
    tag = secrets.token_hex(12)
    name = "tegpu-" + tag
    folder = ROOT / name
    folder.mkdir(mode=0o700, parents=True)
    subprocess.run(
        [
            "ssh-keygen",
            "-q",
            "-t",
            "ed25519",
            "-N",
            "",
            "-C",
            "tegpu",
            "-f",
            str(folder / "key"),
        ],
        check=True,
    )
    if not subnet:
        print("  Preparing dedicated rental network…", flush=True)
        subnet = provider.trial_network(row.project, purpose="rental")
    fresh = provider.confirm_quote(row)
    if not matching(fresh, plan):
        raise ValueError("The selected hardware changed. No GPU requested.")
    seconds = plan["minutes"] * 60
    tier = getattr(fresh, "tier", plan.get("tier", "on_demand"))
    record = {
        "project": row.project,
        "region": row.region,
        "disk_gib": fresh.disk_gib,
        "rate": fresh.total,
        "platform": row.platform,
        "preset": row.preset,
        "tier": tier,
        "flat_spot": bool(getattr(fresh, "flat_spot", False)),
        "spot_cap": getattr(fresh, "spot_cap", 0.0),
        "name": name,
        "tag": tag,
        "profile": provider.PROFILE,
        "state": "pending",
        "expires": time.time() + seconds,
        "timer": time.monotonic() + seconds,
    }
    key = (folder / "key.pub").read_text().strip()
    if settings is not None:
        record["settings"] = settings
    if plan["model"] == PERSONAL_MODEL:
        init = vm_config(key, record["expires"], personal_spec(plan, weights), settings)
    else:
        init = init_vm(key, record["expires"], plan["model"], weights is not None, settings, vram=plan["vram"])
    provider.save(folder, record)
    guard = arm_release(folder)
    print("  Rental ID", name, "· auto-stop armed", flush=True)
    try:
        still_running(record, guard)
        (folder / "requested").touch(exist_ok=False)
        print("  Requesting GPU from Nebius…", flush=True)
        if tier == "preemptible" and not record["flat_spot"]:
            provider.ensure_spot_policy(record)
            provider.save(folder, record)
        args = provider.instance_request(record, subnet, init)
        provider.cloud(*args)
        serve(folder, record, guard, plan, weights, start_client)
    finally:
        if (folder / "requested").exists():
            print("\n  Releasing the rental and verifying removal…", flush=True)
            try:
                provider.release(folder)
                if provider.current(folder)["state"] != "released":
                    raise ValueError("Release still pending.")
            except BaseException:
                print(
                    "  RELEASE UNCONFIRMED. Check the Nebius console now. Retry with --release "
                    + name,
                    file=sys.stderr,
                )
                raise
            finally:
                guard.stdin.close()
        else:
            guard.stdin.close()
        try:
            guard.wait(timeout=4)
        except subprocess.TimeoutExpired:
            pass


def pick_rental(args):
    """Query the customer's own project even when website quotes are unavailable."""
    if not args.quote_only and not (sys.stdin.isatty() and sys.stdout.isatty()):
        raise ValueError(
            "Open Instance Manager in a terminal or use --quote-only to list prices."
        )
    args.minutes = args.minutes or 60
    if args.model is not None:
        args.model = model_tag(args.model)
    preselected = None
    if getattr(args, "setup_first", False) and not args.quote_only and not args.model and not args.model_file and not getattr(args, "personal_gguf", None):
        preselected = pick_weights(None, args)
    while True:
        active_model = preselected[0] if preselected else args.model
        print(
            "  Checking live ToolsEnabled GPU Rentals (Vendors: Nebius, Vast.ai Secure Cloud)…", flush=True
        )
        rows = provider.live_rows(
            args.project, read=provider.QuoteRead(disk_gib=disk_size(active_model))
        )
        if preselected:
            cfg = runtime_settings(args)
            print(
                f"  Pre-selected setup · {display(preselected[1].name if preselected[1] else preselected[0])}"
                f" · {preset_label(cfg)} ({cfg['slots']}×{setting_text('context', cfg['context'])})"
                f" · {args.minutes} min · {DESTINATIONS[args.open]}"
            )
        provider.show_offers(
            rows, getattr(rows, "checked", None) or provider.timestamp()
        )
        if args.quote_only:
            return 0
        if not preselected and not args.model and not args.model_file and not getattr(args, "personal_gguf", None):
            print("  Tip: type M to configure model & settings first, or choose a GPU number.")
            raw = input(f"  Select GPU [1–{len(rows)}]   ·   M setup first   ·   Q back   › ").strip()
            if raw.lower() == "q":
                return 0
            if raw.lower() in ("m", "c"):
                preselected = pick_weights(None, args)
                continue
            if raw.isascii() and raw.isdigit() and 1 <= int(raw) <= len(rows):
                row = rows[int(raw) - 1]
            else:
                print("  Choose a listed number or M.")
                continue
        else:
            row = provider.choose(rows)
        chosen = preselected if preselected is not None else pick_weights(row, args)
        if chosen is None:
            continue
        model, path = chosen
        plan = plan_for(row, args.minutes, model, path, runtime_settings(args))
        return review(plan, subnet_id=args.subnet, path=path, selected=row,
                      start_client=client_for(args.open, plan["settings"]))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--open", choices=tuple(DESTINATIONS), default="api",
                        help="Open a private API, TESolo or TEHarness after the model is ready")
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--setup", type=Path, help="Website setup, read as data only")
    source.add_argument(
        "--choose",
        action="store_true",
        help="Choose a new GPU and model in this terminal",
    )
    models = parser.add_mutually_exclusive_group()
    models.add_argument(
        "--model", metavar="TAG", help="Choose a model by tag when picking a GPU"
    )
    models.add_argument("--model-file", type=Path, help="Local GGUF copy of a reviewed catalog model")
    models.add_argument("--personal-gguf", type=Path, metavar="PATH", help="Your own unreviewed single-file GGUF")
    parser.add_argument(
        "--minutes",
        type=minutes,
        help="Auto-stop in minutes, including setup (default 60 for new rentals)",
    )
    parser.add_argument(
        "--setup-first",
        action="store_true",
        help="Choose model, settings, duration and destination before selecting a GPU",
    )
    add_settings(parser)
    parser.add_argument(
        "--profile", help="Nebius CLI profile (defaults to the active profile)"
    )
    parser.add_argument("--project", help="Use a specific Nebius project")
    parser.add_argument("--subnet", help="Choose an existing subnet in that project")
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--inspect",
        action="store_true",
        help="Show choices without contacting the provider",
    )
    group.add_argument(
        "--quote-only",
        action="store_true",
        help="Check the rate without allocating anything",
    )
    group.add_argument(
        "--release", metavar="ID", help="Retry release of the exact saved rental"
    )
    group.add_argument("--watch", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    os.umask(0o077)
    if args.watch or args.release:
        folder = folder_for(args.watch or args.release)
        if args.watch:
            until_release(folder)
        else:
            _owner(provider.current(folder)).release(folder)
        return 0
    provider.PROFILE = args.profile
    if args.choose or (not args.setup and not SETUP_B64):
        if args.inspect:
            print(
                "  Instance Manager · Choose a GPU in your Nebius project, then a model or GGUF file."
            )
            print("  No saved setup. Use --quote-only for current rates.")
            return 0
        return pick_rental(args)
    if args.model is not None:
        raise ValueError("Use --choose to start a new setup with your own model.")
    plan = get_setup(args.setup)
    if args.minutes is not None:
        plan["minutes"] = args.minutes
    if has_settings(args):
        plan["settings"] = runtime_settings(args, plan.get("settings"))
    if args.personal_gguf and plan["model"] != PERSONAL_MODEL:
        raise ValueError("Select a personal GGUF setup or run --choose --personal-gguf PATH.")
    if plan["model"] == PERSONAL_MODEL and args.model_file:
        raise ValueError("A personal setup uses --personal-gguf PATH. --model-file is for reviewed catalog copies.")
    if args.inspect:
        summary(plan)
        print("  Open in", DESTINATIONS[args.open])
        return 0
    if args.quote_only:
        summary(plan, offer(plan, args.project).total)
        return 0
    return review(
        plan,
        project=args.project,
        subnet_id=args.subnet,
        directory=(args.setup or Path(__file__)).resolve().parent,
        path=args.personal_gguf or args.model_file,
        start_client=client_for(args.open, plan.get("settings")),
    )


def review(
    plan,
    *,
    project=None,
    subnet_id=None,
    directory=None,
    path=None,
    selected=None,
    start_client=None,
    confirm=None,
    max_rate=None,
):
    """Shared by the direct picker and web setups. Requote the exact chosen host.

    A headless rental (started from a TEHarness confirmation dialog) passes the
    word the user typed there and the hourly rate the user saw. It never
    prompts, and refuses when the live rate is above that confirmed rate.
    """
    plan = with_explicit_settings(plan)
    headless = confirm is not None
    if headless:
        if (type(max_rate) not in (int, float) or not math.isfinite(max_rate) or max_rate <= 0):
            raise ValueError("Confirm the hourly rate shown before renting. No GPU requested.")
    elif not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ValueError(
            "Start from a terminal to confirm a rental. Use --quote-only for live rates."
        )
    vast_pick = getattr(selected, "platform", "") == "vast"
    if not all(
        shutil.which(binary) or os.access(Path.home() / ".local/bin" / binary, os.X_OK)
        for binary in (("ssh", "ssh-keygen") if vast_pick else ("ssh", "ssh-keygen", "nebius"))
    ):
        raise ValueError(
            "Install SSH and the Nebius CLI and sign in to your project first."
        )
    os.umask(0o077)
    weights = checked_model(plan, directory or Path.cwd(), path)
    try:
        if selected is None:
            row = offer(plan, project)
        else:
            print("  Rechecking your GPU and price…", flush=True)
            rows = rental_rows(plan, selected.project)
            row = next(
                (
                    r
                    for r in rows
                    if r.identity == selected.identity and matching(r, plan)
                ),
                None,
            )
            if row is None:
                raise ValueError("This GPU is no longer available. No GPU requested.")
        is_vast = getattr(row, "platform", "") == "vast"
        if is_vast:
            subnet = None
        else:
            subnet = (subnet_choice(row.project, subnet_id, headless=True) if headless
                      else subnet_choice(row.project, subnet_id))
        fit = summary(plan, row.total, row=row)
        if is_vast:
            print("  ToolsEnabled GPU Rentals · Vendor: Vast.ai (Secure Cloud datacenter) · billed from your Vast credit · offer", display(row.project))
            o = _vast().exact_offer(_vast().offer_id(row))
            if o is None or not _vast().is_secure(o):
                raise ValueError("This Vast Secure Cloud offer is no longer available. No GPU requested.")
            dl_bytes = model_download_bytes(plan["model"])
            if dl_bytes > 0:
                print(f"  Plus a one-time download charge on this host: about USD "
                      f"{_vast().transfer_usd(o, dl_bytes):.2f} for the model and image")
        else:
            print("  ToolsEnabled GPU Rentals · Vendor: Nebius · Billing project:", display(row.project))
        if round(row.total, 7) != round(plan["rate"], 7):
            print("  The current vendor rate differs from the earlier estimate.")
        print("  Keep this computer online. If release fails, charges can continue.")
        print("  The launcher will release this GPU and its managed disk on exit.")
        if fit["level"] == "danger":
            prompt = "  CRITICAL OOM/CRASH RISK — Type RENT UNSAFE to force-start anyway, or press Enter to cancel: "
            expected = "RENT UNSAFE"
        else:
            prompt = "  Type RENT to start or press Enter to cancel: "
            expected = "RENT"
        if headless:
            if confirm.strip() != expected:
                raise ValueError(f"Type {expected} to confirm this rental. No GPU requested.")
            if round(row.total, 7) > round(max_rate, 7):
                raise ValueError(
                    f"The live rate rose to USD {row.total:.4f}/h, above the confirmed "
                    f"USD {max_rate:.4f}/h. No GPU requested.")
            print(f"  Confirmed in TEHarness · USD {row.total:.4f}/h", flush=True)
        elif input(prompt).strip() != expected:
            print("  Canceled. No GPU requested.")
            return 0

        def stop(*_):
            raise KeyboardInterrupt()

        signal.signal(signal.SIGTERM, stop)
        if hasattr(signal, "SIGHUP"):
            signal.signal(signal.SIGHUP, stop)
        rent(plan, row, subnet, weights, start_client)
    finally:
        if weights:
            weights[0].close()
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (EOFError, KeyboardInterrupt):
        sys.exit(130)
    except ValueError as error:
        print("  " + display(error), file=sys.stderr)
        sys.exit(1)
    except (
        OSError,
        subprocess.SubprocessError,
        KeyError,
        TypeError,
        http.client.HTTPException,
    ):
        print(
            "  Check your SSH tools, provider connection and saved rental status.",
            file=sys.stderr,
        )
        sys.exit(1)
