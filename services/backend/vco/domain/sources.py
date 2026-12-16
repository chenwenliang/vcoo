"""说明书：docs/reference/api.md 3.4 `source_path`、3.7（改这里时同步更新）。只在这里定义，处理程序、资料库、接口都引用这里。"""

HUMAN = "human_caption"
PLATFORM_AUTO = "platform_auto"
AUDIO = "audio"
CAPTION_PATHS = (HUMAN, PLATFORM_AUTO)
ALL_PATHS = (HUMAN, PLATFORM_AUTO, AUDIO)

# source_tracks.source_type → 来源
TRACK_KIND = {HUMAN: HUMAN, PLATFORM_AUTO: PLATFORM_AUTO, "asr": AUDIO}
# 插件上传字幕时的平台标记 → 来源
UPLOAD_KIND = {"manual": HUMAN, "auto": PLATFORM_AUTO}


def is_caption_path(path: str | None) -> bool:
    return path in CAPTION_PATHS


def track_type(path: str) -> str:
    return "asr" if path == AUDIO else path
