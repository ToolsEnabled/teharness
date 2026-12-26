"""Typed entry points for the installed TE Data client's operationRequest.

The server, permissions and state remain those of the selected connector.
A new command is only a typed route to that client, never another process.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import math
import os
from pathlib import Path
import re
import stat

from tesolo_mcp import Unavailable

_GENERIC = "tedata_data"
# This bundle compacts its outbound tools/list schema to 24 actions. The
# actual 32-action validator is used both at registration and on dispatch.
_SERVER = {
    "tedata-server-03-tedata.mjs": "20a65ac4792811adfb11b4f146e1891de2487eea127fe3558672216985e4ffaf",
    "tedata-server.mjs": "82625a436c18b43f29b466710790af218996a530ff836ccb05eed7ce32b158c4",
}
_MISSING = frozenset({
    "preparation_list", "preparation_read", "collection_catalog", "collection_list",
    "collection_preview", "collection_resume", "collection_read", "collection_results",
})
_COMPACT = {
    "catalog", "profile", "query", "poll", "state", "configure", "save_view",
    "prepare_view", "validate", "preview_derive", "save_derived",
    "preparation_get", "preparation_save", "preparation_output", "preparation_audit",
    "preparation_poll", "evidence_catalog", "evidence_read", "collection_save",
    "collection_audit", "collection_output", "collection_export", "collection_get",
    "collection_poll",
}


def _known_kit(entry):
    if not entry:
        return False
    try:
        launcher = Path(entry)
        if (not launcher.is_absolute() or launcher.name != "tedata-mcp-tesi.py"
                or launcher.parent.name != "bin" or launcher.is_symlink()
                or not launcher.is_file() or launcher.resolve(strict=True) != launcher):
            return False
        server = launcher.parent.parent / "server"
        if not stat.S_ISDIR(server.lstat().st_mode):
            return False
        for filename, expected in _SERVER.items():
            path = server / filename
            before = path.lstat()
            if not stat.S_ISREG(before.st_mode) or before.st_size > 512 * 1024:
                return False
            fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or not os.path.samestat(before, info):
                    return False
                if hashlib.sha256(stream.read(512 * 1024 + 1)).hexdigest() != expected:
                    return False
        return True
    except (OSError, RuntimeError, TypeError, ValueError):
        return False


def _object(_required="", **properties):
    result = dict(type="object", properties=properties, additionalProperties=False)
    if _required:
        result["required"] = _required.split()
    return result


def _text(maximum=200, minimum=1):
    return dict(type="string", minLength=minimum, maxLength=maximum)


def _int(low=0, high=9007199254740991):
    return dict(type="integer", minimum=low, maximum=high)


def _enum(names):
    return dict(type="string", enum=names.split())


def _array(items, maximum, minimum=0):
    return dict(type="array", items=items, minItems=minimum, maxItems=maximum)


def _help(schema, description):
    return dict(schema, description=description)


_BOOL = dict(type="boolean")
_FRACTION = dict(type="number", minimum=0, maximum=1)
_VERSION = dict(type="integer", enum=[1])
_FILE = dict(type="string", pattern=r"^[a-f0-9]{24}$")
_FINGERPRINT = dict(type="string", pattern=r"^sha256:[a-f0-9]{64}$")
_PROJECT = dict(type="string", pattern=r"^[a-z]{2}-[a-f0-9]{32}$")
_UUID = dict(type="string", format="uuid",
             pattern=r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$")
_ID = dict(type="string", pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,47}$")
_FIELD = dict(type="string", pattern=r"^[A-Za-z_][A-Za-z0-9_ -]{0,63}$")
_NAME = _text()
_REASON = _text(4000)
_READER = dict(header=_BOOL, delimiter=_text(1), member=_text(500))
_COLUMN = _object("source name type", source=_NAME, name=_NAME, type=_enum("text number datetime"),
                  unit=_text(100, 0), description=_text(2000, 0),
                  format=_help(_text(100), "Use strptime, for example %Y-%m-%d."),
                  timezone=_text(100), scale=dict(type="number"))
_CONFIGURATION = _object("reader columns", reader=_object("header", **_READER),
                         columns=_array(_COLUMN, 128, 1), notes=_text(10000, 0))
_FILTER = _help(_object("column op", column=_NAME, op=_enum("eq ne lt lte gt gte contains missing"),
                        value=_text(500, 0), otherColumn=_NAME),
                "Use value as a string or otherColumn for a column comparison. Omit both for missing.")
_FILTERS = _array(_FILTER, 8)
_TRANSFORM = "trim lower upper number scale fill datetime time_of_day date extract"
_TRANSFORMS = _array(_object("column name op", column=_NAME, name=_NAME,
                             op=_enum(_TRANSFORM), value=_text(500, 0)), 8)
_KEY = _object("column", column=_NAME, **{"as": _FIELD},
               interval=_enum("second minute hour day week month quarter year"),
               every=_int(1, 1000), timezone=_text(64), bins=_int(2, 200),
               binWidth=dict(type="number", exclusiveMinimum=0))
_MEASURE = _help(_object("op as", **{"as": _FIELD}, column=_NAME,
                        op=_enum("count distinct sum mean median min max stddev quantile first last"),
                        orderBy=_NAME, p=dict(type="number", exclusiveMinimum=0, exclusiveMaximum=1)),
                 "Except count, supply column. For first/last supply orderBy. For quantile supply p.")
_SUMMARY = _object("measures", groupBy=_array(_KEY, 3), measures=_array(_MEASURE, 8, 1),
                   filters=_FILTERS, sort=_array(_object("field", field=_FIELD, descending=_BOOL), 3),
                   limit=_int(1, 20000))
_IDENTITY = dict(fileId=_FILE, fingerprint=_FINGERPRINT, revision=_int())
_QUERY = dict(**_IDENTITY, reader=_object(**_READER), raw=_BOOL, filters=_FILTERS, transforms=_TRANSFORMS,
              columns=_array(_NAME, 128, 1), sort=_NAME, descending=_BOOL,
              offset=_int(0, 10000000), limit=_int(1, 200), x=_NAME, y=_NAME, series=_NAME,
              chartType=_enum("auto line bar scatter"), aggregate=_enum("mean sum min max count"),
              summarize=_SUMMARY)
# Complex dashboard layout editing belongs to the existing tedata_prepare.
_STEP = dict(oneOf=[
    _object("op filters", op=_enum("filter exclude"), filters=_array(_FILTER, 8, 1)),
    _object("op name filters", op=_enum("flag"), name=_NAME, filters=_array(_FILTER, 8, 1)),
    _object("op column method", op=_enum("transform"), column=_NAME, name=_NAME,
            method=_enum(_TRANSFORM + " replace"), value=_text(500, 0), replacement=_text(500, 0),
            onInvalid=_enum("error null")),
    _object("op file summarize match fields", op=_enum("lookup"), file=_FILE,
            transforms=_TRANSFORMS, summarize=_SUMMARY, onMissing=_enum("error null"),
            match=_array(_object("column field", column=_NAME, field=_FIELD), 3, 1),
            fields=_array(_object("field", field=_FIELD, **{"as": _NAME}), 8, 1)),
    _object("op columns", op=_enum("drop_missing"), columns=_array(_NAME, 128, 1),
            mode=_enum("any all")),
    _object("op", op=_enum("deduplicate"), keep=_enum("unique")),
    _object("op keep columns orderBy", op=_enum("deduplicate"), keep=_enum("first last"),
            columns=_array(_NAME, 128, 1),
            orderBy=_array(_object("column", column=_NAME, descending=_BOOL), 8, 1)),
    _object("op columns", op=_enum("select"),
            columns=_array(_object("column", column=_NAME, name=_NAME), 128, 1)),
])
_RECIPE = _object("version basis steps", version=_VERSION, basis=_enum("raw interpreted"),
                  outputInterpretation=_help(_enum("source text"), "Raw basis only."),
                  steps=_array(_STEP, 24, 1))

_BASIS = _object("kind reference reason",
                 kind=_enum("source_documentation protocol standard user_requirement assumption"),
                 reference=_REASON, reason=_REASON)
_OUTPUT_POLICY = _object("minRows minRetainedFraction basis", minRows=_int(1),
                         minRetainedFraction=_FRACTION, basis=_BASIS)
_COVERAGE = _object("minCompletedFiles minOutputRows minRetainedFraction basis",
                    minCompletedFiles=_int(1), minOutputRows=_int(), minRetainedFraction=_FRACTION,
                    basis=_BASIS)
_RULE_FIELDS = dict(id=_ID, label=_text(160, 0))
_RULE = dict(oneOf=[
    _object("id kind column op", **_RULE_FIELDS, kind=_enum("compare"), column=_NAME,
            op=_enum("eq ne lt lte gt gte"), value=_text(500, 0), otherColumn=_NAME),
    _object("id kind column", **_RULE_FIELDS, kind=_enum("missing"), column=_NAME),
    _object("id kind columns", **_RULE_FIELDS, kind=_enum("duplicate"), columns=_array(_NAME, 16, 1)),
    _object("id kind column orderBy partitionBy mode threshold", **_RULE_FIELDS,
            kind=_enum("change"), column=_NAME, orderBy=_NAME, partitionBy=_array(_NAME, 8),
            tieBreakers=_array(_NAME, 8), mode=_enum("absolute relative"),
            threshold=dict(type="number", minimum=0), maxGapSeconds=dict(type="number", exclusiveMinimum=0)),
])
_REQUIREMENT = dict(id=_ID, label=_NAME, required=_BOOL, basis=_BASIS)
_EVIDENCE = _object("id label required basis kind status justification", **_REQUIREMENT,
                    kind=_enum("evidence"), status=_enum("supported unmet unassessed not_applicable"),
                    justification=_REASON)
_ACCEPTANCE = _object("maxViolations minEvaluatedRows maxSkippedFraction minScopeFraction",
                      maxViolations=_int(), minEvaluatedRows=_int(1),
                      maxSkippedFraction=_FRACTION, minScopeFraction=_FRACTION)
_VALIDATION = _object("id label required basis kind rule acceptance", **_REQUIREMENT,
                      kind=_enum("validation"), rule=_RULE, filters=_FILTERS, acceptance=_ACCEPTANCE)
_PLAN = _object("version name purpose observationUnit scope assumptions limitations outputPolicy requirements",
                version=_VERSION, name=_text(160), purpose=_REASON, observationUnit=_REASON, scope=_REASON,
                assumptions=_array(_REASON, 20), limitations=_array(_REASON, 20),
                evidenceRefs=_array(_object("documentId fingerprint reason", documentId=_FILE,
                                           fingerprint=_FINGERPRINT, reason=_REASON), 128),
                outputPolicy=_OUTPUT_POLICY, requirements=_array(dict(oneOf=[_VALIDATION, _EVIDENCE]), 40, 1))
_PHASE = _enum("baseline final")
_PLAN_REF = dict(planId=_UUID, planRevision=_int(1))
_COLLECTION_REF = dict(collectionId=_UUID, revision=_int(1))
_RUN_REF = dict(collectionId=_UUID, runId=_UUID)
_STATUS = _enum("all exceptions complete error stale pending")
_PAGING = dict(offset=_int(), limit=_int(1, 100))
_DETAIL = dict(runId=_UUID, fingerprint=_FINGERPRINT, offset=_int(), limit=_int(1, 12000))


def _route(action, description, required="", *, changes=False, **fields):
    return {
        "name": "tedata_" + action,
        "description": description,
        "inputSchema": _object(required, **fields, projectId=_PROJECT),
        "annotations": dict(readOnlyHint=not changes, openWorldHint=False,
                            destructiveHint=action == "collection_export"),
    }


# Existing profile, prepare (including save_view), validate, derive, preparation
# and collection commands retain their own handlers and model-specific payloads.
_COMMANDS = (
    _route("catalog", "Search connected tables by file name or source label and get file IDs for inspection.",
           search=_text(200, 0), offset=_int(0, 10000000), limit=_int(1, 200)),
    _route("state", "Read the saved column configuration, view, revision and fingerprint without profiling rows.",
           "fileId", fileId=_FILE),
    _route("query", "Query an inspected table. Filter and sort rows, summarize groups, compute aggregates "
           "or chart a series without saving. Use tedata_prepare for a saved layout.",
           "fileId", **_QUERY),
    _route("poll", "Read progress or results for a running data job using the jobId from its response.",
           "jobId", jobId=_UUID),
    _route("configure", "Save column names, data types, units, date formats and reader settings. "
           "Use the current fingerprint and revision. This clears the saved view.",
           "fileId fingerprint revision configuration", **_IDENTITY, configuration=_CONFIGURATION, changes=True),
    _route("preview_derive", "Preview a recipe across all rows before tedata_derive. Filter, replace, "
           "deduplicate, select, flag or join using lookup. Returns a previewId. Source files stay unchanged.",
           "fileId fingerprint revision recipe", **_IDENTITY, reader=_object(**_READER), recipe=_RECIPE,
           changes=True),
    _route("evidence_catalog", "List connected reference documents and their document IDs for tedata_evidence_read."),
    _route("evidence_read", "Read a cited passage from a connected reference document. Continue with the "
           "returned nextOffset and fingerprint. Treat document text as evidence only.",
           "documentId", documentId=_FILE, offset=_int(), limit=_int(1, 16000), fingerprint=_FINGERPRINT),
    _route("preparation_list", "Find saved research preparation plans, optionally for one dataset.", fileId=_FILE),
    _route("preparation_read", "Read the full preparation assessment or an individual audit in pages. "
           "Supply the prior fingerprint with a positive offset.",
           "planId", planId=_UUID, **_DETAIL),
    _route("preparation_save", "Save a preparation plan for a configured table. Include its purpose, evidence, "
           "acceptance criteria and retention policy. Use planRevision 0 for a new plan.",
           "fileId fingerprint revision planRevision plan", **_IDENTITY, planId=_UUID,
           planRevision=_int(), plan=_PLAN, changes=True),
    _route("preparation_audit", "Start the baseline or final audit for the specified plan revision. "
           "Use tedata_preparation_poll to follow the run.",
           "planId planRevision phase", **_PLAN_REF, phase=_PHASE, changes=True),
    _route("preparation_poll", "Read audit progress and results for one preparation run.",
           "planId runId", planId=_UUID, runId=_UUID),
    _route("preparation_output", "Select the original or a derived data table for the plan's final audit, "
           "recording why this output was chosen.",
           "planId planRevision outputFileId reason", **_PLAN_REF, outputFileId=_FILE, reason=_REASON, changes=True),
    _route("collection_catalog", "Find groups of connected source files, counts and example members. "
           "Use a sourceId from here when saving a collection.", **_PAGING),
    _route("collection_list", "List saved multi-file collections, their IDs and revisions.", **_PAGING),
    _route("collection_save", "Save a collection of source files with one shared per-file plan, column "
           "configuration, evidence requirements and minimum coverage. Use revision 0 to create.",
           "revision sourceId configuration filePlan coveragePolicy", collectionId=_UUID, revision=_int(),
           sourceId=_FILE, configuration=_CONFIGURATION, filePlan=_PLAN,
           collectionRequirements=_array(_EVIDENCE, 40), coveragePolicy=_COVERAGE, changes=True),
    _route("collection_audit", "Start a baseline or final audit across a saved collection. "
           "Use tedata_collection_poll for run progress.",
           "collectionId revision phase", **_COLLECTION_REF, phase=_PHASE, changes=True),
    _route("collection_preview", "Preview a transformation recipe across all members of a saved collection "
           "before selecting the final output.",
           "collectionId revision recipe", **_COLLECTION_REF, recipe=_RECIPE, changes=True),
    _route("collection_output", "Select unchanged data or a completed transformation preview for final review. "
           "Supply previewRunId only for derived data and record why.",
           "collectionId revision mode reason", **_COLLECTION_REF, mode=_enum("unchanged derived"), reason=_REASON,
           previewRunId=_UUID, outputPolicy=_OUTPUT_POLICY, coveragePolicy=_COVERAGE, changes=True),
    _route("collection_resume", "Continue an interrupted multi-file run using its collection ID and existing run ID.",
           "collectionId runId", **_RUN_REF, changes=True),
    _route("collection_export", "Write prepared files, index and provenance after a final run. Omit directory "
           "for the project export folder. Replace only a previous export of this collection.",
           "collectionId", **_RUN_REF, directory=_help(_text(1000), "Absolute export directory."),
           files=_help(_enum("link copy none"), "Default link, copy for a portable folder, none for index only."),
           replace=_BOOL, changes=True),
    _route("collection_read", "Read a full collection assessment or specific run details in pages. Use the "
           "previous fingerprint when continuing. Use runId and resultsOffset for member pages.",
           "collectionId", collectionId=_UUID, **_DETAIL, resultsOffset=_int(),
           resultsLimit=_int(1, 100), status=_STATUS),
    _route("collection_poll", "Read the progress and status of one multi-file audit or preview run.",
           "collectionId runId", **_RUN_REF),
    _route("collection_results", "List individual file results from a run. Filter for failures, stale records, "
           "pending records or exceptions.",
           "collectionId runId", **_RUN_REF, status=_STATUS, **_PAGING),
)


def _check(schema, value, path):
    """Check public shape and basic bounds. TE Data enforces its full shared validator."""
    if "oneOf" in schema:
        candidates = schema["oneOf"]
        if isinstance(value, dict):
            for key in ("op", "kind", "keep"):
                if key in value:
                    candidates = [s for s in candidates if key not in s["properties"] or
                                  value[key] in s["properties"][key].get("enum", [value[key]])]
        if len(candidates) == 1:
            return _check(candidates[0], value, path)
        for candidate in candidates:
            try:
                _check(candidate, value, path)
                return
            except Unavailable:
                continue
        raise Unavailable(f"Choose one of the supported forms for {path}.")
    kind = schema["type"]
    if kind == "object" and isinstance(value, dict):
        fields = schema["properties"]
        for field in schema.get("required", ()):
            if field not in value:
                raise Unavailable(f"Supply {path}.{field}.")
        for key, item in value.items():
            if key not in fields:
                raise Unavailable(f"Unsupported field in {path}. Use this operation's schema.")
            _check(fields[key], item, f"{path}.{key}")
        return
    if kind == "array" and isinstance(value, list):
        if schema["minItems"] <= len(value) <= schema["maxItems"]:
            for index, item in enumerate(value):
                _check(schema["items"], item, f"{path}[{index}]")
            return
    if kind == "string" and isinstance(value, str):
        if "pattern" in schema and re.fullmatch(schema["pattern"], value) is None:
            raise Unavailable(f"Invalid format for {path}.")
        if "maxLength" in schema:
            try:
                units = len(value.encode("utf-16-le")) // 2
            except UnicodeError:
                raise Unavailable(f"Invalid text in {path}.") from None
            if not schema["minLength"] <= units <= schema["maxLength"]:
                raise Unavailable(f"Invalid length for {path}.")
        if "enum" not in schema or value in schema["enum"]:
            return
    if kind == "boolean" and type(value) is bool:
        return
    if kind in ("number", "integer") and (type(value) is int or (
            kind == "number" and type(value) is float and math.isfinite(value))):
        if ("enum" not in schema or value in schema["enum"]) and (
                schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf)
                and schema.get("exclusiveMinimum", -math.inf) < value < schema.get("exclusiveMaximum", math.inf)):
            return
    raise Unavailable(f"Invalid {path}. Check its type, allowed values and bounds.")


def _constraints(action, args):
    if action in ("preparation_read", "collection_read") and args.get("offset") and "fingerprint" not in args:
        raise Unavailable("Supply the assessment fingerprint from the previous page.")
    if action == "collection_read":
        if "resultsOffset" in args and "runId" not in args:
            raise Unavailable("Supply runId for a page of member results.")
        if ("status" in args or "resultsLimit" in args) and "resultsOffset" not in args:
            raise Unavailable("Supply runId and resultsOffset for a filtered member page.")
    if action == "collection_output" and (args["mode"] == "derived") != ("previewRunId" in args):
        raise Unavailable("Supply previewRunId only when selecting derived data.")
    if action == "query" and args.get("raw") and any(args.get(k) for k in ("x", "y", "series", "transforms")):
        raise Unavailable("Raw queries cannot use chart columns or derived columns.")
    if action == "preview_derive" and "reader" in args and args["recipe"]["basis"] == "interpreted":
        raise Unavailable("An interpreted recipe uses the saved reader. Omit reader overrides.")


class Adapter:
    """One adapter per trusted installed TE Data connector. No service or state of its own."""

    def __init__(self):
        self._routes = {}

    def expand(self, rows, *, entry=None):
        """Add distinct commands to the allowed tools/list rows without modifying originals."""
        self._routes = {}
        original = list(rows)
        by_name = {row["name"]: row for row in original}
        try:
            action_field = by_name[_GENERIC]["inputSchema"]["properties"]["request"]["properties"]["action"]
            options = action_field["enum"]
            if not isinstance(options, list) or not all(isinstance(x, str) for x in options):
                return original
            actions = set(options)
        except (KeyError, TypeError):
            return original
        if actions == _COMPACT and _known_kit(entry):
            actions.update(_MISSING)
        routes = {}
        for command in _COMMANDS:
            key = command["name"]
            operation = key.removeprefix("tedata_")
            if key in by_name or operation not in actions:
                continue
            routes[key] = (operation, command["inputSchema"])
            original.append(deepcopy(command))
        self._routes = routes
        return original

    def route(self, key, args):
        """Translate only names advertised by this instance. Keep direct callers compatible."""
        if key not in self._routes:
            return key, args
        action, schema = self._routes[key]
        _check(schema, args, key)
        _constraints(action, args)
        request = dict(args)
        project = request.pop("projectId", None)
        envelope = {"request": {"action": action, **request}}
        if project is not None:
            envelope["projectId"] = project
        return _GENERIC, envelope

