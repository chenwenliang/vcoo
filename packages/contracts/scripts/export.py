"""从后端导出 OpenAPI 与错误码（契约唯一来源是后端代码）。由 build.mjs 调用。"""
import json
import os
import sys
from pathlib import Path

os.environ.setdefault("VCO_TOKEN_SECRET", "contract-export-only-contract-export-only")
os.environ.setdefault("VCO_MASTER_KEYS", "1:" + "a" * 43 + "=")
out = Path(sys.argv[1])

from vco.api.main import create_app  # noqa: E402
from vco.domain.jobs import JOB_ERROR_CODES  # noqa: E402
from vco.errors import ADMIN_ERROR_CODES, ERROR_CODES  # noqa: E402

(out / "openapi.json").write_text(json.dumps(create_app().openapi(), ensure_ascii=False, indent=2) + "\n")
(out / "error-codes.json").write_text(json.dumps({"errors": sorted(ERROR_CODES), "job_errors": list(JOB_ERROR_CODES), "admin_errors": sorted(ADMIN_ERROR_CODES)}, indent=2) + "\n")
