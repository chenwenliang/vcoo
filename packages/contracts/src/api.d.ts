// 由 scripts/build.mjs 生成，请勿手改。
export interface paths {
    "/api/v1/health": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Health
         * @description simulated：API 或处理程序任一使用模拟模型服务（ISS-029），网站与插件面板据此显示“模拟模式”提示条。
         *     worker：处理程序此刻 ok 正常 / bad 有处理程序没报到 / none 一个都没有（S4 D5，与看板 M30 同一判断）；返回码仍是 200（Q5）
         */
        get: operations["health_api_v1_health_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/rules": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Auth Rules
         * @description 注册与登录的输入规则（F04.9）：只在后端定义，网站读这里做即时提示，后端提交时再校验一遍。
         */
        get: operations["auth_rules_api_v1_auth_rules_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/captcha": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get Captcha
         * @description 图形校验码（F04.9）：注册、登录、找回密码每次都要（PLAN-009-v1 Q6）。
         */
        get: operations["get_captcha_api_v1_auth_captcha_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/register": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Register */
        post: operations["register_api_v1_auth_register_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/login": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Password Login */
        post: operations["password_login_api_v1_auth_login_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/password-reset": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Password Reset Request
         * @description 找回密码（F04.10）：不论邮箱是否注册、是否超过次数都回答已发送；邮件在回复之后再发，回复快慢与邮箱是否存在无关。
         */
        post: operations["password_reset_request_api_v1_auth_password_reset_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/password-reset/check": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Password Reset Check */
        post: operations["password_reset_check_api_v1_auth_password_reset_check_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/password-reset/confirm": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Password Reset Confirm
         * @description 设置新密码：成功后这个账户所有网站和插件登录都已退出，本浏览器的登录 Cookie 也一并清掉。
         */
        post: operations["password_reset_confirm_api_v1_auth_password_reset_confirm_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/google/start": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Google Start */
        get: operations["google_start_api_v1_auth_google_start_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/google/callback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Google Callback */
        get: operations["google_callback_api_v1_auth_google_callback_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/extension/code": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Extension Code */
        post: operations["extension_code_api_v1_auth_extension_code_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/extension/exchange": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Extension Exchange */
        post: operations["extension_exchange_api_v1_auth_extension_exchange_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/refresh": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Refresh */
        post: operations["refresh_api_v1_auth_refresh_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/extension/revoke": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Extension Revoke */
        post: operations["extension_revoke_api_v1_auth_extension_revoke_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/auth/logout": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Logout
         * @description 退出：会话还有效时作废它和成对的登录（F04.11）；已失效（作废、过期、Cookie 不对）也照样清掉本浏览器的登录 Cookie、回答成功
         *     （PLAN-015-v1-C2：以前回答“登录已过期”，Cookie 清不掉）。会话有效时仍要核对来源与 CSRF。
         */
        post: operations["logout_api_v1_auth_logout_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Me */
        get: operations["me_api_v1_me_get"];
        put?: never;
        post?: never;
        /** Delete Me */
        delete: operations["delete_me_api_v1_me_delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/password": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Me Password
         * @description 管理员重置密码后先改密码（F18.2 U2）：只在账户“必须改密码”时可用；改完这一份登录恢复正常。
         */
        post: operations["me_password_api_v1_me_password_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/preferences": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Prefs */
        get: operations["get_prefs_api_v1_me_preferences_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /** Patch Prefs */
        patch: operations["patch_prefs_api_v1_me_preferences_patch"];
        trace?: never;
    };
    "/api/v1/me/terms": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Accept Terms */
        post: operations["accept_terms_api_v1_me_terms_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/legal": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Legal
         * @description 当前注册协议与隐私说明的版本、生效日期（F04.8；不用登录）。
         */
        get: operations["legal_api_v1_legal_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/identities/google": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Link Google */
        post: operations["link_google_api_v1_me_identities_google_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/identities/{identity_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Unlink */
        delete: operations["unlink_api_v1_me_identities__identity_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/me/last-watched": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Last Watched */
        get: operations["last_watched_api_v1_me_last_watched_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Library */
        get: operations["list_library_api_v1_library_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Library Detail */
        get: operations["library_detail_api_v1_library__item_id__get"];
        put?: never;
        post?: never;
        /**
         * Library Delete
         * @description 详情删除（F10.5）：当前这一份；来自共享的只移除
         */
        delete: operations["library_delete_api_v1_library__item_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/videos/{video_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Library Delete Video
         * @description 资料库卡片删除（F10.5）：这个视频你的全部字幕；有内容的匿名转为平台公共字幕
         */
        delete: operations["library_delete_video_api_v1_library_videos__video_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/timeline": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Library Timeline */
        get: operations["library_timeline_api_v1_library__item_id__timeline_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/export": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Library Export */
        get: operations["library_export_api_v1_library__item_id__export_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/sentences/{sentence_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Library Sentence Save
         * @description 修改 / 补写一句的译文（F10.8）：只改自己生成的字幕的译文
         */
        put: operations["library_sentence_save_api_v1_library__item_id__sentences__sentence_id__put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/sentences/{sentence_id}/edit": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /**
         * Library Sentence Restore
         * @description 恢复原译文（F10.8）
         */
        delete: operations["library_sentence_restore_api_v1_library__item_id__sentences__sentence_id__edit_delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/sharing": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /**
         * Library Sharing
         * @description 开启 / 撤销共享（F11.1）：只有自己生成的那份；开启要过门槛，撤销不看门槛
         */
        put: operations["library_sharing_api_v1_library__item_id__sharing_put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/library/{item_id}/source-language": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Library Source Language */
        put: operations["library_source_language_api_v1_library__item_id__source_language_put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/watch-progress": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Watch Progress */
        post: operations["watch_progress_api_v1_watch_progress_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/model-profiles": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Profiles */
        get: operations["list_profiles_api_v1_model_profiles_get"];
        put?: never;
        /** Save Profile */
        post: operations["save_profile_api_v1_model_profiles_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/model-profiles/{profile_id}/key": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Delete Key */
        delete: operations["delete_key_api_v1_model_profiles__profile_id__key_delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/model-profiles/{profile_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Delete Profile */
        delete: operations["delete_profile_api_v1_model_profiles__profile_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/model-profiles/{profile_id}/test": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Test Profile */
        post: operations["test_profile_api_v1_model_profiles__profile_id__test_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/languages": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Languages */
        get: operations["languages_api_v1_languages_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/domains": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Domains */
        get: operations["domains_api_v1_domains_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/asr/self-hosted-spec": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Self Hosted Asr Spec
         * @description 说明页“自建语音识别服务的格式”里的数字（ISS-126，Plan Q1 不需要登录）：直接取识别调用实际用的值，页面不另写一份。
         */
        get: operations["self_hosted_asr_spec_api_v1_asr_self_hosted_spec_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/model-options": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Model Options
         * @description 设置页可选的模型（F18.4）：不需要登录（Q2，与语言、领域清单一样）；不缓存，后台改了刷新就能看到。
         */
        get: operations["model_options_api_v1_model_options_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/extension/latest": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Extension Latest
         * @description 当前版本（F18.7 起读数据库里后台发布的那一版；回答字段与改动前读文件时相同）。
         */
        get: operations["extension_latest_api_v1_extension_latest_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/extension/download": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Extension Download
         * @description 安装页“下载插件”（F18.1b，M1）：记一次下载再转到当前安装包。同一来源每小时超过上限的只转不记；记录出错也照常转。
         *     可带来源网站域名（ref）与推广参数（utm_*，见 stats.UTM_KEYS）。
         */
        get: operations["extension_download_api_v1_extension_download_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/extension/files/{name}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Extension File
         * @description 已发布的安装包（F18.7）：不需要登录、不计数（计数在 /extension/download）；文件不见了或被改动时不给错包。
         */
        get: operations["extension_file_api_v1_extension_files__name__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/extension/installs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Extension Installs
         * @description 插件报“已安装 / 更新”（F18.1b，M2、M5）：随机安装编号，不含个人信息；同一编号只记第一次。
         *     带插件登录令牌时关联账户（只认第一个）；令牌无效当作没登录。只看令牌、不读网站 Cookie。
         */
        post: operations["extension_installs_api_v1_extension_installs_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/usage/watch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Usage Watch
         * @description 看双语字幕的时长（F18.1b，M7、M11、M19）：插件本机累计后报来的一份汇总；同一编号只算一次，按收到时的日期累加。
         */
        post: operations["usage_watch_api_v1_usage_watch_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/videos/resolve": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Resolve Video */
        post: operations["resolve_video_api_v1_videos_resolve_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List Jobs */
        get: operations["list_jobs_api_v1_jobs_get"];
        put?: never;
        /** Create Job */
        post: operations["create_job_api_v1_jobs_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Job */
        get: operations["get_job_api_v1_jobs__job_id__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/snapshot": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get Snapshot */
        get: operations["get_snapshot_api_v1_jobs__job_id__snapshot_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/playback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Playback */
        post: operations["playback_api_v1_jobs__job_id__playback_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/source-track": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Source Track Upload */
        post: operations["source_track_upload_api_v1_jobs__job_id__source_track_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/audio-segments": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Audio Segment
         * @description 录音路径（ISS-181 S3）：上传插件切好的一段（Opus / WAV，或只报静音）。同序号同内容只算一次。
         */
        post: operations["audio_segment_api_v1_jobs__job_id__audio_segments_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/audio-chunks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Audio Chunk
         * @description 旧方式（每秒一包原始声音）不再接收（ISS-181 S3 D8）：一律回答 audio.not_accepting（reason = client_outdated），旧插件停止录音。
         */
        post: operations["audio_chunk_api_v1_jobs__job_id__audio_chunks_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/capture-end": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Capture End
         * @description 录音路径：采集结束（停止、关页、换视频、退出登录、播完）。已收到的声音照常处理完。
         */
        post: operations["capture_end_api_v1_jobs__job_id__capture_end_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Cancel */
        post: operations["cancel_api_v1_jobs__job_id__cancel_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Resume */
        post: operations["resume_api_v1_jobs__job_id__resume_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/subtitle-matches": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Subtitle Matches
         * @description 按视频、源语言、目标语言、领域查找自己最合适的一份已保存字幕；不建任务、不调用模型。
         */
        post: operations["subtitle_matches_api_v1_subtitle_matches_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/subtitle-versions/{version_id}/reuse": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Version Reuse
         * @description 加载别人共享的字幕（F11.2）：确认还在共享后建授权与资料库“来自共享”一项；不建任务、不调用模型。
         */
        post: operations["version_reuse_api_v1_subtitle_versions__version_id__reuse_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/subtitle-versions/{version_id}/cues": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Version Cues
         * @description 读取一份已保存字幕（整片）。只能读自己的或有授权的（F11.2），越权与不存在同样返回 not_found。读到时记一次加载（F18.1b；每人每天每份字幕只算一次）。
         */
        get: operations["version_cues_api_v1_subtitle_versions__version_id__cues_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/jobs/{job_id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Job Events */
        get: operations["job_events_api_v1_jobs__job_id__events_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/rules": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Admin Rules
         * @description 后台网站的规则（一处定义）：菜单、密码与账号规则、自动退出时间。
         */
        get: operations["admin_rules_api_v1_admin_rules_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/captcha": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Admin Captcha */
        get: operations["admin_captcha_api_v1_admin_captcha_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/auth/login": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Admin Login */
        post: operations["admin_login_api_v1_admin_auth_login_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/auth/logout": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Admin Logout
         * @description 退出：会话已失效也照样清 Cookie、回答成功（可重复调用）。
         */
        post: operations["admin_logout_api_v1_admin_auth_logout_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/me": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Admin Me */
        get: operations["admin_me_api_v1_admin_me_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/me/password": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Admin Change Password */
        post: operations["admin_change_password_api_v1_admin_me_password_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/me/ping": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Admin Ping
         * @description “继续使用”：刷新最后操作时间（admin_principal 已做）。
         */
        post: operations["admin_ping_api_v1_admin_me_ping_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/audit/denied": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Admin Denied
         * @description 后台网站打开了没有权限的菜单页：只记“访问没有权限的菜单”这一种；其实有权限或菜单不存在就不记。
         */
        post: operations["admin_denied_api_v1_admin_audit_denied_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/admins": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Admins List */
        get: operations["admins_list_api_v1_admin_admins_get"];
        put?: never;
        /** Admins Create */
        post: operations["admins_create_api_v1_admin_admins_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/admins/{admin_id}/roles": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Admins Roles */
        put: operations["admins_roles_api_v1_admin_admins__admin_id__roles_put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/admins/{admin_id}/reset-password": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Admins Reset */
        post: operations["admins_reset_api_v1_admin_admins__admin_id__reset_password_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/admins/{admin_id}/disable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Admins Disable */
        post: operations["admins_disable_api_v1_admin_admins__admin_id__disable_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/admins/{admin_id}/enable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Admins Enable */
        post: operations["admins_enable_api_v1_admin_admins__admin_id__enable_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/roles": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Roles List */
        get: operations["roles_list_api_v1_admin_roles_get"];
        put?: never;
        /** Roles Create */
        post: operations["roles_create_api_v1_admin_roles_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/roles/{role_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Roles Update */
        put: operations["roles_update_api_v1_admin_roles__role_id__put"];
        post?: never;
        /** Roles Delete */
        delete: operations["roles_delete_api_v1_admin_roles__role_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/audit": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Audit List
         * @description 时间范围由后台网站按管理员所在时区换算后传入（from 含、to 不含）。
         */
        get: operations["audit_list_api_v1_admin_audit_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/users": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Users List */
        get: operations["users_list_api_v1_admin_users_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/users/{user_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Users Detail */
        get: operations["users_detail_api_v1_admin_users__user_id__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/users/{user_id}/disable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Users Disable */
        post: operations["users_disable_api_v1_admin_users__user_id__disable_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/users/{user_id}/enable": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Users Enable */
        post: operations["users_enable_api_v1_admin_users__user_id__enable_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/users/{user_id}/reset-password": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Users Reset */
        post: operations["users_reset_api_v1_admin_users__user_id__reset_password_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/videos": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Content Videos */
        get: operations["content_videos_api_v1_admin_content_videos_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/public-stats": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Content Public Stats */
        get: operations["content_public_stats_api_v1_admin_content_public_stats_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/videos/{video_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Content Video */
        get: operations["content_video_api_v1_admin_content_videos__video_id__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/versions/{version_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Content Version */
        get: operations["content_version_api_v1_admin_content_versions__version_id__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/versions/{version_id}/lines": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Content Lines */
        get: operations["content_lines_api_v1_admin_content_versions__version_id__lines_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/content/delete": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Content Delete */
        post: operations["content_delete_api_v1_admin_content_delete_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/models": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Models List */
        get: operations["models_list_api_v1_admin_models_get"];
        put?: never;
        /** Models Create */
        post: operations["models_create_api_v1_admin_models_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/models/{option_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Models Update */
        put: operations["models_update_api_v1_admin_models__option_id__put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/models/{option_id}/enabled": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Models Enabled */
        post: operations["models_enabled_api_v1_admin_models__option_id__enabled_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/models/{option_id}/move": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Models Move */
        post: operations["models_move_api_v1_admin_models__option_id__move_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/usage/report": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Usage Report */
        get: operations["usage_report_api_v1_admin_usage_report_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/prices": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Prices List */
        get: operations["prices_list_api_v1_admin_prices_get"];
        put?: never;
        /** Prices Add */
        post: operations["prices_add_api_v1_admin_prices_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/prices/rates": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Prices Rates */
        put: operations["prices_rates_api_v1_admin_prices_rates_put"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/prices/fetch": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Prices Fetch */
        post: operations["prices_fetch_api_v1_admin_prices_fetch_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/prices/apply": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Prices Apply */
        post: operations["prices_apply_api_v1_admin_prices_apply_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/prices/{price_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        /** Prices Edit */
        put: operations["prices_edit_api_v1_admin_prices__price_id__put"];
        post?: never;
        /** Prices Delete */
        delete: operations["prices_delete_api_v1_admin_prices__price_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/config/mail": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Mail Get */
        get: operations["mail_get_api_v1_admin_config_mail_get"];
        /** Mail Save */
        put: operations["mail_save_api_v1_admin_config_mail_put"];
        post?: never;
        /**
         * Mail Reset
         * @description 改回用服务器配置文件（Q3）。
         */
        delete: operations["mail_reset_api_v1_admin_config_mail_delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/config/mail/test": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Mail Test
         * @description 发一封测试信（用页面上填的设置，没保存的也算；不保存设置）。
         */
        post: operations["mail_test_api_v1_admin_config_mail_test_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/ops": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Ops Get
         * @description 运行状态页（D6）：此刻（最近 ops_window_s）、趋势、各表、告警。只读，不记审计（与看板一致）
         */
        get: operations["ops_get_api_v1_admin_ops_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/ops/alerts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Ops Alerts
         * @description 所有后台页面顶部的提示条（D4）：只有未恢复的告警；没有“运行状态”权限的管理员不调用（403）
         */
        get: operations["ops_alerts_api_v1_admin_ops_alerts_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/release": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Release Get */
        get: operations["release_get_api_v1_admin_release_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/release/upload": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Release Upload
         * @description 上传安装包并检查（请求体就是 zip 内容）。最多读到上限多 1 字节，超了按“安装包太大”说明，不往下读。
         */
        post: operations["release_upload_api_v1_admin_release_upload_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/release/uploads/{upload_id}/publish": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Release Publish */
        post: operations["release_publish_api_v1_admin_release_uploads__upload_id__publish_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/release/uploads/{upload_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        /** Release Cancel */
        delete: operations["release_cancel_api_v1_admin_release_uploads__upload_id__delete"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/release/versions/{target}/rollback": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Release Rollback */
        post: operations["release_rollback_api_v1_admin_release_versions__target__rollback_post"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/dashboard": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Dashboard Get
         * @description 看板首页：最近 7 / 30 / 90 天到昨天（第三之三节）。不筛选时用每天定时算好的（第十二节）；带一个筛选的常用值每天定时也多算好（C6 Q10），
         *     其余带筛选的现算并保存当天。处理程序状态每次现读。
         */
        get: operations["dashboard_get_api_v1_admin_dashboard_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/admin/dashboard/metric/{metric_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Dashboard Metric
         * @description 指标详情页（第十节、第十一节）：到昨天为止，最长 dashboard_max_span_days 天。
         *     默认画面（最近 30 天、不筛选、默认粒度与页签）用每天定时算好的（第十二节）；最近 7 / 90 / 180 天（不筛选）每天定时也多算好（C6 Q10）；
         *     其余现算并保存当天。
         */
        get: operations["dashboard_metric_api_v1_admin_dashboard_metric__metric_id__get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/dev/captcha-answer": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Dev Captcha Answer
         * @description 仅开发 / 测试（正式环境没有这个接口）：自动测试读取校验码答案（PLAN-009-v1-F04.9 Q4）。
         */
        get: operations["dev_captcha_answer_api_v1_dev_captcha_answer_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/v1/dev/outbox": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Dev Outbox */
        get: operations["dev_outbox_api_v1_dev_outbox_get"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** AdminCreateIn */
        AdminCreateIn: {
            /** Account */
            account: string;
            /** Display Name */
            display_name?: string;
            /** Role Ids */
            role_ids: string[];
        };
        /** AdminList */
        AdminList: {
            /** Items */
            items: components["schemas"]["AdminOut"][];
        };
        /** AdminLoginIn */
        AdminLoginIn: {
            /** Account */
            account: string;
            /** Password */
            password: string;
            /** Captcha Id */
            captcha_id: string;
            /** Captcha Answer */
            captcha_answer: string;
        };
        /** AdminMe */
        AdminMe: {
            /** Id */
            id: string;
            /** Account */
            account: string;
            /** Display Name */
            display_name: string;
            /** Roles */
            roles: components["schemas"]["RoleRef"][];
            /** Menus */
            menus: string[];
            /** Must Change Password */
            must_change_password: boolean;
        };
        /** AdminMeEnvelope */
        AdminMeEnvelope: {
            admin: components["schemas"]["AdminMe"];
        };
        /** AdminOut */
        AdminOut: {
            /** Id */
            id: string;
            /** Account */
            account: string;
            /** Display Name */
            display_name: string;
            /** Roles */
            roles: components["schemas"]["RoleRef"][];
            /** Disabled */
            disabled: boolean;
            /** Must Change Password */
            must_change_password: boolean;
            /** Last Login At */
            last_login_at: string | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Version */
            version: number;
        };
        /** AdminRolesIn */
        AdminRolesIn: {
            /** Role Ids */
            role_ids: string[];
            /** Version */
            version: number;
        };
        /** AdminRules */
        AdminRules: {
            /** Menus */
            menus: string[];
            /** Password Min Len */
            password_min_len: number;
            /** Password Max Len */
            password_max_len: number;
            /** Password Pattern */
            password_pattern: string;
            /** Password Forbidden */
            password_forbidden: string;
            /** Account Pattern */
            account_pattern: string;
            /** Login Max Failures */
            login_max_failures: number;
            /** Login Lock Minutes */
            login_lock_minutes: number;
            /** Idle S */
            idle_s: number;
            /** Idle Warn S */
            idle_warn_s: number;
            /** Audit Retention Days */
            audit_retention_days: number;
        };
        /** AdminUsageReport */
        AdminUsageReport: {
            /** Days */
            days: number;
            /**
             * By
             * @enum {string}
             */
            by: "day" | "user" | "model";
            /**
             * First Day
             * Format: date
             */
            first_day: string;
            /**
             * Last Day
             * Format: date
             */
            last_day: string;
            /** Stats Timezone */
            stats_timezone: string;
            /** Usd To Cny */
            usd_to_cny: number;
            /** Rates Date */
            rates_date: string;
            total: components["schemas"]["AdminUsageTotal"];
            /** Rows */
            rows: components["schemas"]["AdminUsageRow"][];
            /** Page */
            page: number;
            /** Pages */
            pages: number;
            /** Row Count */
            row_count: number;
        };
        /** AdminUsageRow */
        AdminUsageRow: {
            /** Calls */
            calls: number;
            /** Tokens In */
            tokens_in: number;
            /** Tokens Out */
            tokens_out: number;
            /** Audio Ms */
            audio_ms: number;
            /** Usd */
            usd: number | null;
            /** Has Unpriced */
            has_unpriced: boolean;
            maybe: components["schemas"]["CostMaybe"];
            /** Free */
            free: number;
            /** Key */
            key: string;
            /** Label */
            label: string;
            /** Purpose */
            purpose: ("translate" | "asr") | null;
            /** Model */
            model: string | null;
            /** Provider */
            provider: string | null;
            /** Host */
            host: string | null;
            /** Self Hosted */
            self_hosted: boolean;
        };
        /**
         * AdminUsageTotal
         * @description calls、用量、usd 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费、确认未收费另给
         */
        AdminUsageTotal: {
            /** Calls */
            calls: number;
            /** Tokens In */
            tokens_in: number;
            /** Tokens Out */
            tokens_out: number;
            /** Audio Ms */
            audio_ms: number;
            /** Usd */
            usd: number | null;
            /** Has Unpriced */
            has_unpriced: boolean;
            maybe: components["schemas"]["CostMaybe"];
            /** Free */
            free: number;
        };
        /** AdminWithPassword */
        AdminWithPassword: {
            admin: components["schemas"]["AdminOut"];
            /** Password */
            password: string;
        };
        /** Anchor */
        Anchor: {
            /** F */
            f: number;
            /** M */
            m: number;
            /** R */
            r: number;
        };
        /** AudioSegmentOut */
        AudioSegmentOut: {
            /** Accepted */
            accepted: boolean;
            /** Duplicate */
            duplicate: boolean;
            /** Status */
            status: string;
            /**
             * Format
             * @enum {string}
             */
            format: "opus" | "wav";
        };
        /** AuditAdmin */
        AuditAdmin: {
            /** Id */
            id: string;
            /** Account */
            account: string;
        };
        /** AuditItem */
        AuditItem: {
            /** Id */
            id: number;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Admin Id */
            admin_id: string | null;
            /** Account */
            account: string;
            /** Action */
            action: string;
            /** Target Type */
            target_type: string | null;
            /** Target Id */
            target_id: string | null;
            /** Target Label */
            target_label: string | null;
            /** Result */
            result: string;
        };
        /** AuditPage */
        AuditPage: {
            /** Items */
            items: components["schemas"]["AuditItem"][];
            /** Total */
            total: number;
            /** Page */
            page: number;
            /** Page Size */
            page_size: number;
            /** Admins */
            admins: components["schemas"]["AuditAdmin"][];
            /** Actions */
            actions: string[];
        };
        /** AuthRules */
        AuthRules: {
            /** Email Max Len */
            email_max_len: number;
            /** Password Min Len */
            password_min_len: number;
            /** Password Max Len */
            password_max_len: number;
            /** Password Pattern */
            password_pattern: string;
            /** Mail Available */
            mail_available: boolean;
            /** Reset Link Minutes */
            reset_link_minutes: number;
            /** Reset Resend Wait S */
            reset_resend_wait_s: number;
        };
        /** CaptchaOut */
        CaptchaOut: {
            /** Captcha Id */
            captcha_id: string;
            /** Image */
            image: string;
        };
        /** CaptionTrack */
        CaptionTrack: {
            /** Lang */
            lang: string;
            /**
             * Kind
             * @enum {string}
             */
            kind: "manual" | "auto";
        };
        /** CaptureEndIn */
        CaptureEndIn: {
            /**
             * Reason
             * @enum {string}
             */
            reason: "user" | "ended" | "navigate" | "closed" | "logout" | "error";
        };
        /** ContentDeleteIn */
        ContentDeleteIn: {
            /** Ids */
            ids: string[];
        };
        /** ContentDeleteOut */
        ContentDeleteOut: {
            /** Deleted */
            deleted: number;
            /** Missing */
            missing: number;
        };
        /** ContentLine */
        ContentLine: {
            /** Start Ms */
            start_ms: number;
            /** End Ms */
            end_ms: number;
            /** Source Text */
            source_text: string;
            /** Target Text */
            target_text: string;
        };
        /** ContentLines */
        ContentLines: {
            /** Lines */
            lines: components["schemas"]["ContentLine"][];
            /** Offset */
            offset: number;
            /** Total */
            total: number;
        };
        /** ContentPublicStats */
        ContentPublicStats: {
            /** Total */
            total: number;
            /** Videos */
            videos: number;
            /** Week */
            week: number;
            /** Month */
            month: number;
            /** Loads */
            loads: number;
            /** Loads Since */
            loads_since: string | null;
            /** Stats Timezone */
            stats_timezone: string;
        };
        /** ContentVersion */
        ContentVersion: {
            /** Id */
            id: string;
            /** Video Id */
            video_id: string;
            /** Source Language */
            source_language: string;
            /** Detected Source Language */
            detected_source_language: string | null;
            /** Target Language */
            target_language: string;
            /** Owner Id */
            owner_id: string | null;
            /** Owner Email */
            owner_email: string | null;
            /**
             * Kind
             * @enum {string}
             */
            kind: "private" | "shared" | "public";
            /** Status */
            status: string;
            /** Percent */
            percent: number | null;
            /** Loads */
            loads: number;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
            /** Public At */
            public_at: string | null;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
        };
        /** ContentVersionDetail */
        ContentVersionDetail: {
            video: components["schemas"]["ContentVideo"];
            version: components["schemas"]["ContentVersion"];
            /** Lines */
            lines: number;
            /** Loads Since */
            loads_since: string | null;
        };
        /** ContentVideo */
        ContentVideo: {
            /** Id */
            id: string;
            /** Platform */
            platform: string;
            /** Canonical Url */
            canonical_url: string;
            /** Title */
            title: string;
            /** Cover Url */
            cover_url: string | null;
            /** Duration Ms */
            duration_ms: number | null;
        };
        /** ContentVideoDetail */
        ContentVideoDetail: {
            video: components["schemas"]["ContentVideo"];
            /** Versions */
            versions: components["schemas"]["ContentVersion"][];
            /** Total */
            total: number;
            /** Page */
            page: number;
            /** Page Size */
            page_size: number;
            /** Loads Since */
            loads_since: string | null;
        };
        /** ContentVideoPage */
        ContentVideoPage: {
            /** Items */
            items: components["schemas"]["ContentVideoRow"][];
            /** Total */
            total: number;
            /** Page */
            page: number;
            /** Page Size */
            page_size: number;
            /** Owner Email */
            owner_email: string | null;
            /** Delete Max */
            delete_max: number;
        };
        /** ContentVideoRow */
        ContentVideoRow: {
            video: components["schemas"]["ContentVideo"];
            /** Versions */
            versions: number;
            /** Version Ids */
            version_ids: string[];
            /** Complete */
            complete: boolean;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
            /** Public At */
            public_at: string | null;
        };
        /**
         * CostMaybe
         * @description 可能收费（PLAN-015-v1-A3b）：请求已发给服务商、没拿到完整回答的调用，服务商可能已收费；不计入参考花费 / 估算费用
         */
        CostMaybe: {
            /** Calls */
            calls: number;
            /** Usd */
            usd: number | null;
            /** No Usage */
            no_usage: number;
            /** No Price */
            no_price: number;
        };
        /** CueIn */
        CueIn: {
            /** Start Ms */
            start_ms: number;
            /** End Ms */
            end_ms: number;
            /** Text */
            text: string;
        };
        /** CueOut */
        CueOut: {
            /** Cue Id */
            cue_id: string;
            /** Revision */
            revision: number;
            /** Epoch */
            epoch: number;
            /** Start Ms */
            start_ms: number;
            /** End Ms */
            end_ms: number;
            /** Source Text */
            source_text: string;
            /** Target Text */
            target_text: string;
            /** Finalized */
            finalized: boolean;
            /** Sentence Id */
            sentence_id?: string | null;
        };
        /** DashCell */
        DashCell: {
            /**
             * St
             * @enum {string}
             */
            st: "none" | "zero" | "na" | "wait" | "small" | "ok";
            /** V */
            v: number | null;
            /** Delta */
            delta: {
                [key: string]: unknown;
            } | null;
            /** Notes */
            notes: {
                [key: string]: unknown;
            }[];
            /**
             * Has Delta
             * @default false
             */
            has_delta: boolean;
            /** R */
            r?: {
                [key: string]: unknown;
            } | null;
        };
        /** DashMeta */
        DashMeta: {
            /**
             * Rec Start
             * Format: date
             */
            rec_start: string;
            /** Rec Days */
            rec_days: number;
            /**
             * Yesterday
             * Format: date
             */
            yesterday: string;
            /** Small N */
            small_n: number;
            /** Top N */
            top_n: number;
            /** Ranges */
            ranges: number[];
            /** Presets */
            presets: number[];
            /** Max Span */
            max_span: number;
            /** Timezone */
            timezone: string;
            /** Build At */
            build_at: string;
            /** Usd To Cny */
            usd_to_cny: number;
            /** Defs */
            defs: {
                [key: string]: {
                    [key: string]: unknown;
                };
            };
        };
        /** DashboardOut */
        DashboardOut: {
            /**
             * Kind
             * @constant
             */
            kind: "dashboard";
            /** Days */
            days: number;
            /** Cur */
            cur: string[];
            /** Prev */
            prev: string[];
            /** Dates */
            dates: string[];
            /** Prev Dates */
            prev_dates: string[];
            /** Cover Cur */
            cover_cur: string;
            /** Cover Prev */
            cover_prev: string;
            /** Tiles */
            tiles: {
                [key: string]: components["schemas"]["DashCell"];
            };
            /** Series */
            series: {
                [key: string]: (number | null)[][];
            };
            /** Funnel */
            funnel: unknown[][] | null;
            /** Cohorts */
            cohorts: {
                [key: string]: unknown;
            }[];
            /** Dist */
            dist: {
                [key: string]: unknown;
            };
            meta: components["schemas"]["DashMeta"];
            /** Options */
            options: {
                [key: string]: string[];
            };
            worker: components["schemas"]["WorkerStatus"];
        };
        /** DeleteMeIn */
        DeleteMeIn: {
            /**
             * Confirm
             * @constant
             */
            confirm: true;
        };
        /** DeniedIn */
        DeniedIn: {
            /** Menu */
            menu: string;
        };
        /** DomainInput */
        DomainInput: {
            /** Id */
            id: string;
            /** Custom Text */
            custom_text?: string | null;
        };
        /** DomainList */
        DomainList: {
            /** Items */
            items: string[];
            /** Custom */
            custom: {
                [key: string]: unknown;
            };
        };
        /** EndUserDetail */
        EndUserDetail: {
            /** Id */
            id: string;
            /** Email */
            email: string;
            /**
             * Status
             * @enum {string}
             */
            status: "active" | "mustChange" | "disabled";
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Last Used Day */
            last_used_day: string | null;
            /** Subtitles */
            subtitles: number;
            /** Shared */
            shared: number;
            /** Month Calls */
            month_calls: number;
            /** Month Usd */
            month_usd: number | null;
            /** Month Has Unpriced */
            month_has_unpriced: boolean;
            month_maybe: components["schemas"]["CostMaybe"];
            /** Month Free */
            month_free: number;
            /** First Generation At */
            first_generation_at: string | null;
            /** Models */
            models: components["schemas"]["EndUserModel"][];
            /** Web Sessions */
            web_sessions: number;
            /** Extension Sessions */
            extension_sessions: number;
            /** Terms Version */
            terms_version: string | null;
            /** Country */
            country: string | null;
            /** Ui Language */
            ui_language: string | null;
            /** Browser Language */
            browser_language: string | null;
            /** Acquisition */
            acquisition: {
                [key: string]: string;
            } | null;
            /** Signup Via */
            signup_via: string | null;
        };
        /** EndUserEnvelope */
        EndUserEnvelope: {
            user: components["schemas"]["EndUserDetail"];
            /** Usd To Cny */
            usd_to_cny: number;
            /** Last Used Since */
            last_used_since: string | null;
            /** Stats Timezone */
            stats_timezone: string;
        };
        /** EndUserModel */
        EndUserModel: {
            /** Purpose */
            purpose: string;
            /** Protocol */
            protocol: string;
            /** Model */
            model: string;
        };
        /** EndUserPage */
        EndUserPage: {
            /** Items */
            items: components["schemas"]["EndUserRow"][];
            /** Total */
            total: number;
            /** Page */
            page: number;
            /** Page Size */
            page_size: number;
            /** Usd To Cny */
            usd_to_cny: number;
            /** Last Used Since */
            last_used_since: string | null;
            /** Stats Timezone */
            stats_timezone: string;
        };
        /**
         * EndUserRow
         * @description month_calls、month_usd 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费、确认未收费另给
         */
        EndUserRow: {
            /** Id */
            id: string;
            /** Email */
            email: string;
            /**
             * Status
             * @enum {string}
             */
            status: "active" | "mustChange" | "disabled";
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
            /** Last Used Day */
            last_used_day: string | null;
            /** Subtitles */
            subtitles: number;
            /** Shared */
            shared: number;
            /** Month Calls */
            month_calls: number;
            /** Month Usd */
            month_usd: number | null;
            /** Month Has Unpriced */
            month_has_unpriced: boolean;
            month_maybe: components["schemas"]["CostMaybe"];
            /** Month Free */
            month_free: number;
        };
        /** EndUserWithPassword */
        EndUserWithPassword: {
            user: components["schemas"]["EndUserDetail"];
            /** Usd To Cny */
            usd_to_cny: number;
            /** Last Used Since */
            last_used_since: string | null;
            /** Stats Timezone */
            stats_timezone: string;
            /** Password */
            password: string;
        };
        /** ErrorBody */
        ErrorBody: {
            /** Code */
            code: string;
            /** Message */
            message: string;
            /** Retryable */
            retryable: boolean;
            /** Request Id */
            request_id: string;
            /** Details */
            details: {
                [key: string]: unknown;
            };
        };
        /**
         * ExportOut
         * @description 导出文件（F10.3）：网站预览开头几行，下载时原样存成文件（加 UTF-8 标记）
         */
        ExportOut: {
            /**
             * Format
             * @enum {string}
             */
            format: "srt" | "txt";
            /** File Name */
            file_name: string;
            /** Content */
            content: string;
            /** Complete */
            complete: boolean;
            coverage: components["schemas"]["LibraryCoverage"];
        };
        /** ExtCodeIn */
        ExtCodeIn: {
            /** Code Challenge */
            code_challenge: string;
        };
        /** ExtExchangeIn */
        ExtExchangeIn: {
            /** Code */
            code: string;
            /** Code Verifier */
            code_verifier: string;
        };
        /** ExtensionCode */
        ExtensionCode: {
            /** Code */
            code: string;
            /** Expires In S */
            expires_in_s: number;
        };
        /** ExtensionLatest */
        ExtensionLatest: {
            /** Version */
            version: string;
            /** Date */
            date: string;
            /** Size Bytes */
            size_bytes: number | null;
            /** Download Url */
            download_url: string | null;
            /** Sha256 */
            sha256: string | null;
            /** Notes */
            notes: {
                [key: string]: string;
            };
            /** Store Listed */
            store_listed: boolean;
            /** Store Url */
            store_url: string | null;
            /** Dev Build */
            dev_build?: string | null;
        };
        /** ExtensionTokens */
        ExtensionTokens: {
            /** Access Token */
            access_token: string;
            /** Access Expires At */
            access_expires_at: number;
            /** Refresh Token */
            refresh_token: string;
            /** User Id */
            user_id: string;
        };
        /** Health */
        Health: {
            /**
             * Status
             * @constant
             */
            status: "ok";
            /** Simulated */
            simulated: boolean;
            /**
             * Worker
             * @enum {string}
             */
            worker: "ok" | "bad" | "none";
        };
        /** Identity */
        Identity: {
            /** Id */
            id: string;
            /**
             * Provider
             * @enum {string}
             */
            provider: "email" | "google";
            /** Email */
            email: string | null;
        };
        /** InstallIn */
        InstallIn: {
            /** Install Id */
            install_id: string;
            /**
             * Kind
             * @enum {string}
             */
            kind: "install" | "update";
            /** Version */
            version?: string | null;
            /** Browser Language */
            browser_language?: string | null;
        };
        /**
         * JobAudio
         * @description 没字幕视频的切段设置（ISS-181 S3 D3）：数字只在后端设置里定义，插件按它切段、编码
         */
        JobAudio: {
            /**
             * Format
             * @enum {string}
             */
            format: "opus" | "wav";
            /** Bitrate */
            bitrate: number;
            /** Vad On */
            vad_on: number;
            /** Vad Off */
            vad_off: number;
            /** Min Gap S */
            min_gap_s: number;
            /** Min Speech S */
            min_speech_s: number;
            /** Min Seg S */
            min_seg_s: number;
            /** Target Seg S */
            target_seg_s: number;
            /** Max Seg S */
            max_seg_s: number;
            /** Lead Keep S */
            lead_keep_s: number;
            /** Idle Flush S */
            idle_flush_s: number;
            /** Ahead Flush S */
            ahead_flush_s: number;
            /** Ahead Stall S */
            ahead_stall_s: number;
            /** Ahead Stall Window S */
            ahead_stall_window_s: number;
            /** Ahead Quiet Flush S */
            ahead_quiet_flush_s: number;
        };
        /** JobCreate */
        JobCreate: {
            /** Video Id */
            video_id: string;
            /** Source Language */
            source_language?: string;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["DomainInput"];
            /** Translation Profile Id */
            translation_profile_id?: string | null;
            /** Asr Profile Id */
            asr_profile_id?: string | null;
            /**
             * Source Policy
             * @enum {string}
             */
            source_policy?: "human_then_audio" | "audio_only";
            /** Initial Position Ms */
            initial_position_ms?: number;
            /** Force Regenerate */
            force_regenerate?: boolean;
            video_meta?: components["schemas"]["VideoMeta"];
            /**
             * Source Path
             * @enum {string}
             */
            source_path: "human_caption" | "platform_auto" | "audio";
            /** Continue Version Id */
            continue_version_id?: string | null;
            /** Continue Shared Version Id */
            continue_shared_version_id?: string | null;
            /** Audio Upload */
            audio_upload?: "segments" | null;
        };
        /** JobCreateOut */
        JobCreateOut: {
            job: components["schemas"]["JobOut"] | null;
            /** Cache Hit */
            cache_hit: boolean;
            /** Version Id */
            version_id?: string | null;
        };
        /** JobList */
        JobList: {
            /** Items */
            items: components["schemas"]["JobOut"][];
            /** Next Cursor */
            next_cursor: string | null;
        };
        /** JobOut */
        JobOut: {
            /** Id */
            id: string;
            /**
             * Status
             * @enum {string}
             */
            status: "created" | "probing" | "awaiting_capture" | "running" | "waiting_input" | "blocked_configuration" | "completed" | "partial" | "failed" | "cancelled";
            /**
             * Mode
             * @enum {string}
             */
            mode: "generate" | "fill_gaps";
            /** Error Code */
            error_code: string | null;
            /** Error Purpose */
            error_purpose?: ("asr" | "translation") | null;
            /** Version Id */
            version_id: string;
            /** Parent Job Id */
            parent_job_id: string | null;
            video: components["schemas"]["JobVideo"] | null;
            /** Title */
            title: string;
            /** Source Language */
            source_language: string | null;
            /** Target Language */
            target_language: string | null;
            /** Domain */
            domain: {
                [key: string]: unknown;
            } | null;
            /** Source Path */
            source_path: string | null;
            audio?: components["schemas"]["JobAudio"] | null;
            progress?: components["schemas"]["JobProgress"] | null;
            /**
             * Rate Limited
             * @default false
             */
            rate_limited: boolean;
            /**
             * Initiated By
             * @constant
             */
            initiated_by: "extension";
            /** Last Event Seq */
            last_event_seq: number;
            /** Created At */
            created_at: string;
            /** Updated At */
            updated_at: string;
            /** Finished At */
            finished_at: string | null;
        };
        /** JobProgress */
        JobProgress: {
            /** Done */
            done: number;
            /** Total */
            total: number;
            /** Failed */
            failed: number;
            /**
             * Refused
             * @default 0
             */
            refused: number;
            /** Received Ms */
            received_ms?: number | null;
            /** Prepared Until Ms */
            prepared_until_ms?: number | null;
            /** Prepared From Ms */
            prepared_from_ms?: number | null;
        };
        /** JobVideo */
        JobVideo: {
            /** Id */
            id: string;
            /** Platform */
            platform: string;
            /** Canonical Url */
            canonical_url: string;
            /** Duration Ms */
            duration_ms: number | null;
        };
        /** LanguageItem */
        LanguageItem: {
            /** Tag */
            tag: string;
            /** Rtl */
            rtl: boolean;
        };
        /** LanguageList */
        LanguageList: {
            /** Items */
            items: components["schemas"]["LanguageItem"][];
            /** Allow Custom */
            allow_custom: boolean;
        };
        /** LastWatched */
        LastWatched: {
            video: components["schemas"]["LastWatchedVideo"];
            /** Position Ms */
            position_ms: number;
            /** Updated At */
            updated_at: string;
            library_item: components["schemas"]["LastWatchedItem"] | null;
        };
        /** LastWatchedItem */
        LastWatchedItem: {
            /** Id */
            id: string;
            /** Title */
            title: string;
            /** Subtitle Version Id */
            subtitle_version_id: string;
        };
        /** LastWatchedOut */
        LastWatchedOut: {
            last_watched: components["schemas"]["LastWatched"] | null;
        };
        /** LastWatchedVideo */
        LastWatchedVideo: {
            /** Id */
            id: string;
            /** Platform */
            platform: string;
            /** Platform Video Id */
            platform_video_id: string;
            /** Canonical Url */
            canonical_url: string;
        };
        /** LegalOut */
        LegalOut: {
            /** Version */
            version: string;
            /** Effective Date */
            effective_date: string;
        };
        /** LibraryCounts */
        LibraryCounts: {
            /** All */
            all: number;
            /** Partial */
            partial: number;
            /** Shared By Me */
            shared_by_me: number;
            /** Shared With Me */
            shared_with_me: number;
        };
        /** LibraryCoverage */
        LibraryCoverage: {
            /** Complete */
            complete: boolean;
            /**
             * Label
             * @enum {string}
             */
            label: "complete" | "percent" | "processed_only" | "untranslated" | "stopped" | "translating";
            /** Processed Ms */
            processed_ms: number;
            /** Total Ms */
            total_ms: number | null;
            /** Percent */
            percent: number | null;
            /** Untranslated Cues */
            untranslated_cues: number;
            /** Total Cues */
            total_cues: number;
            /** Blocks */
            blocks: number[][];
            /** Gaps */
            gaps: number[][];
        };
        /** LibraryCue */
        LibraryCue: {
            /** Start Ms */
            start_ms: number;
            /** Source Text */
            source_text: string;
            /** Target Text */
            target_text: string;
        };
        /** LibraryDeleteOut */
        LibraryDeleteOut: {
            counts: components["schemas"]["LibraryCounts"];
        };
        /** LibraryDetail */
        LibraryDetail: {
            /** Id */
            id: string;
            /** Subtitle Version Id */
            subtitle_version_id: string;
            video: components["schemas"]["SavedVideo"];
            /** Title */
            title: string;
            /** Author */
            author: string;
            /** Cover Url */
            cover_url: string | null;
            /** Duration Ms */
            duration_ms: number | null;
            /** Source Language */
            source_language: string;
            /** Detected Source Language */
            detected_source_language: string | null;
            /** Source Language Override */
            source_language_override: string | null;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["SavedDomain"];
            /** Source Kind */
            source_kind: ("human_caption" | "platform_auto" | "audio") | null;
            /** Created At */
            created_at: string;
            /**
             * Origin
             * @enum {string}
             */
            origin: "mine" | "shared";
            /** Sharing Enabled */
            sharing_enabled: boolean;
            /** Shared At */
            shared_at: string | null;
            /** Shared Updated At */
            shared_updated_at: string | null;
            /** Share Min Ms */
            share_min_ms: number;
            /** Share Min Percent */
            share_min_percent: number;
            /** Share Block */
            share_block: ("not_owner" | "simulated" | "no_content" | "below_threshold") | null;
            first_cue: components["schemas"]["LibraryCue"] | null;
            /** Exportable */
            exportable: boolean;
            hit: components["schemas"]["LibraryHit"] | null;
            coverage: components["schemas"]["LibraryCoverage"];
            job: components["schemas"]["LibraryJob"] | null;
            /** Continue At Ms */
            continue_at_ms: number | null;
            /** Siblings */
            siblings: components["schemas"]["LibraryEntry"][];
            /** Total Lines */
            total_lines: number;
            /** Cue Lines */
            cue_lines: number;
            usage: components["schemas"]["VersionUsage"];
        };
        /** LibraryEntry */
        LibraryEntry: {
            /** Id */
            id: string;
            /** Subtitle Version Id */
            subtitle_version_id: string;
            video: components["schemas"]["SavedVideo"];
            /** Title */
            title: string;
            /** Author */
            author: string;
            /** Cover Url */
            cover_url: string | null;
            /** Duration Ms */
            duration_ms: number | null;
            /** Source Language */
            source_language: string;
            /** Detected Source Language */
            detected_source_language: string | null;
            /** Source Language Override */
            source_language_override: string | null;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["SavedDomain"];
            /** Source Kind */
            source_kind: ("human_caption" | "platform_auto" | "audio") | null;
            /** Created At */
            created_at: string;
            /**
             * Origin
             * @enum {string}
             */
            origin: "mine" | "shared";
            /** Sharing Enabled */
            sharing_enabled: boolean;
            /** Shared At */
            shared_at: string | null;
            /** Shared Updated At */
            shared_updated_at: string | null;
            /** Share Min Ms */
            share_min_ms: number;
            /** Share Min Percent */
            share_min_percent: number;
            /** Share Block */
            share_block: ("not_owner" | "simulated" | "no_content" | "below_threshold") | null;
            first_cue: components["schemas"]["LibraryCue"] | null;
            /** Exportable */
            exportable: boolean;
            hit: components["schemas"]["LibraryHit"] | null;
            coverage: components["schemas"]["LibraryCoverage"];
            job: components["schemas"]["LibraryJob"] | null;
            /** Continue At Ms */
            continue_at_ms: number | null;
        };
        /**
         * LibraryGroup
         * @description 资料库一张卡 = 一个视频（F10.6）
         */
        LibraryGroup: {
            /** Video Id */
            video_id: string;
            video: components["schemas"]["SavedVideo"];
            /** Title */
            title: string;
            /** Author */
            author: string;
            /** Cover Url */
            cover_url: string | null;
            /** Duration Ms */
            duration_ms: number | null;
            /** Created At */
            created_at: string;
            /** Versions */
            versions: components["schemas"]["LibraryEntry"][];
        };
        /** LibraryHit */
        LibraryHit: {
            /** Start Ms */
            start_ms: number;
            /** Source Text */
            source_text: string;
            /** Target Text */
            target_text: string;
            /** Cue Id */
            cue_id: string;
        };
        /**
         * LibraryJob
         * @description 这份字幕进行中 / 需要处理的任务（F10.7）
         */
        LibraryJob: {
            /** Id */
            id: string;
            /**
             * Status
             * @enum {string}
             */
            status: "running" | "blocked";
            /** Error Code */
            error_code: string | null;
            /** Error Purpose */
            error_purpose: ("asr" | "translation") | null;
            /** Source Path */
            source_path: ("human_caption" | "platform_auto" | "audio") | null;
        };
        /** LibraryOut */
        LibraryOut: {
            /** Items */
            items: components["schemas"]["LibraryGroup"][];
            /** Total */
            total: number;
            counts: components["schemas"]["LibraryCounts"];
            /** Target Languages */
            target_languages: string[];
            /** Next Cursor */
            next_cursor: string | null;
        };
        /** LinkIn */
        LinkIn: {
            /** Return To */
            return_to?: string;
            /** Ui Language */
            ui_language?: string | null;
        };
        /** LoginIn */
        LoginIn: {
            /** Captcha Id */
            captcha_id: string;
            /** Captcha Answer */
            captcha_answer: string;
            /** Email */
            email: string;
            /** Password */
            password: string;
        };
        /** MailLastTest */
        MailLastTest: {
            /** Ok */
            ok: boolean | null;
            /**
             * At
             * Format: date-time
             */
            at: string;
        };
        /** MailRules */
        MailRules: {
            /** Modes */
            modes: string[];
            /** Securities */
            securities: string[];
            /** Host Max */
            host_max: number;
            /** User Max */
            user_max: number;
            /** Password Max */
            password_max: number;
            /** From Max */
            from_max: number;
            /** Port Min */
            port_min: number;
            /** Port Max */
            port_max: number;
            /** Alert To Max */
            alert_to_max: number;
        };
        /** MailSaveIn */
        MailSaveIn: {
            /**
             * Mode
             * @enum {string}
             */
            mode: "smtp" | "off";
            /** Host */
            host?: string;
            /** Port */
            port?: number;
            /**
             * Security
             * @enum {string}
             */
            security?: "starttls" | "ssl" | "none";
            /** Username */
            username?: string;
            /** Password */
            password?: string | null;
            /** From Addr */
            from_addr?: string;
            /** Register Notice */
            register_notice?: boolean;
            /** Alert To */
            alert_to?: string[] | null;
            /** Version */
            version: number;
        };
        /** MailSettingsOut */
        MailSettingsOut: {
            /**
             * Source
             * @enum {string}
             */
            source: "admin" | "env";
            /**
             * Status
             * @enum {string}
             */
            status: "ok" | "off" | "incomplete" | "dev_outbox" | "password_unreadable";
            /** Mode */
            mode: ("smtp" | "off") | null;
            /** Host */
            host: string;
            /** Port */
            port: number;
            /**
             * Security
             * @enum {string}
             */
            security: "starttls" | "ssl" | "none";
            /** Username */
            username: string;
            /** Password Mask */
            password_mask: string | null;
            /** From Addr */
            from_addr: string;
            /** Register Notice */
            register_notice: boolean;
            /** Alert To */
            alert_to: string[];
            last_test: components["schemas"]["MailLastTest"] | null;
            /** Version */
            version: number;
            rules: components["schemas"]["MailRules"];
        };
        /** MailTestIn */
        MailTestIn: {
            /**
             * Mode
             * @enum {string}
             */
            mode: "smtp" | "off";
            /** Host */
            host?: string;
            /** Port */
            port?: number;
            /**
             * Security
             * @enum {string}
             */
            security?: "starttls" | "ssl" | "none";
            /** Username */
            username?: string;
            /** Password */
            password?: string | null;
            /** From Addr */
            from_addr?: string;
            /** Register Notice */
            register_notice?: boolean;
            /** Alert To */
            alert_to?: string[] | null;
            /** To */
            to: string;
            /**
             * Lang
             * @enum {string}
             */
            lang?: "zh" | "en";
        };
        /** MailTestOut */
        MailTestOut: {
            /** Ok */
            ok: boolean;
            /** Reason */
            reason: string | null;
            /** Code */
            code: number | null;
            last_test: components["schemas"]["MailLastTest"];
        };
        /** MatchIn */
        MatchIn: {
            /** Video Id */
            video_id: string;
            /** Source Language */
            source_language?: string;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["DomainInput"];
        };
        /** MatchOut */
        MatchOut: {
            match: components["schemas"]["SavedVersion"] | null;
            shared?: components["schemas"]["SavedVersion"] | null;
            active_job: components["schemas"]["JobOut"] | null;
            /**
             * Others
             * @default []
             */
            others: components["schemas"]["OtherVersion"][];
            /**
             * Others Total
             * @default 0
             */
            others_total: number;
        };
        /** Me */
        Me: {
            /** Id */
            id: string;
            /** Email */
            email: string | null;
            /** Created At */
            created_at: string;
            /** Identities */
            identities: components["schemas"]["Identity"][];
            preferences: components["schemas"]["Preferences"];
            terms: components["schemas"]["TermsState"];
            /**
             * Must Change Password
             * @default false
             */
            must_change_password: boolean;
        };
        /** MePasswordIn */
        MePasswordIn: {
            /** Password */
            password: string;
        };
        /** MetricDetailOut */
        MetricDetailOut: {
            /**
             * Kind
             * @constant
             */
            kind: "detail";
            /** Id */
            id: string;
            /**
             * Type
             * @enum {string}
             */
            type: "count" | "rate" | "dist" | "time" | "retention";
            /**
             * From
             * Format: date
             */
            from: string;
            /**
             * To
             * Format: date
             */
            to: string;
            /**
             * Gran
             * @enum {string}
             */
            gran: "day" | "week" | "month";
            summary: components["schemas"]["DashCell"];
            /** Prev */
            prev: string[];
            /** Cover Cur */
            cover_cur: string;
            /** Cover Prev */
            cover_prev: string;
            /** M10 */
            m10?: {
                [key: string]: unknown;
            } | null;
            /** Trend */
            trend?: {
                [key: string]: unknown;
            }[] | null;
            /** Trend Prev */
            trend_prev?: {
                [key: string]: unknown;
            }[] | null;
            /** Compose */
            compose?: {
                [key: string]: unknown;
            }[] | null;
            /** Compose Tab */
            compose_tab?: string | null;
            /** Groups */
            groups?: {
                [key: string]: unknown;
            }[] | null;
            /** Groups Tab */
            groups_tab?: string | null;
            /** Reasons */
            reasons?: {
                [key: string]: unknown;
            }[] | null;
            /** Rank */
            rank?: {
                [key: string]: unknown;
            }[] | null;
            /** Rank Tab */
            rank_tab?: string | null;
            /** Rank Wait */
            rank_wait?: {
                [key: string]: unknown;
            } | null;
            /** Matrix */
            matrix?: {
                [key: string]: number;
            } | null;
            /** Bins */
            bins?: {
                [key: string]: unknown;
            } | null;
            /** Models */
            models?: {
                [key: string]: unknown;
            }[] | null;
            /** Cohort */
            cohort?: {
                [key: string]: unknown;
            }[] | null;
            /** Aha Weekly */
            aha_weekly?: {
                [key: string]: unknown;
            }[] | null;
            /** Loads */
            loads?: {
                [key: string]: unknown;
            }[] | null;
            /** Spark Gran */
            spark_gran?: string | null;
            meta: components["schemas"]["DashMeta"];
            /** Options */
            options: {
                [key: string]: string[];
            };
        };
        /** ModelChoice */
        ModelChoice: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /** Protocol */
            protocol: string;
            /** Model */
            model: string;
            /** Endpoint */
            endpoint: string | null;
            /** Tag */
            tag: ("recommended" | "usable") | null;
            hint: components["schemas"]["ModelHint"];
            /** Is Default */
            is_default: boolean;
        };
        /**
         * ModelChoiceList
         * @description 用户设置页下拉（F18.4）：只含后台设为“显示”的，按后台排好的顺序。
         */
        ModelChoiceList: {
            /** Items */
            items: components["schemas"]["ModelChoice"][];
            /** Protocols */
            protocols: {
                [key: string]: string[];
            };
            /** Endpoints */
            endpoints: {
                [key: string]: string;
            };
        };
        /** ModelEnabledIn */
        ModelEnabledIn: {
            /** Enabled */
            enabled: boolean;
            /** Version */
            version: number;
        };
        /** ModelHint */
        ModelHint: {
            /** Zh */
            zh: string | null;
            /** En */
            en: string | null;
            /** Ja */
            ja: string | null;
        };
        /** ModelMoveIn */
        ModelMoveIn: {
            /**
             * Direction
             * @enum {integer}
             */
            direction: -1 | 1;
            /** Version */
            version: number;
            /** Neighbor Id */
            neighbor_id: string;
            /** Neighbor Version */
            neighbor_version: number;
        };
        /** ModelOptionIn */
        ModelOptionIn: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /** Protocol */
            protocol: string;
            /** Model */
            model: string;
            /** Endpoint */
            endpoint?: string | null;
            /** Tag */
            tag?: ("recommended" | "usable") | null;
            /** Hint Zh */
            hint_zh?: string | null;
            /** Hint En */
            hint_en?: string | null;
            /** Hint Ja */
            hint_ja?: string | null;
            /** Is Default */
            is_default?: boolean;
            /** Enabled */
            enabled?: boolean;
        };
        /** ModelOptionMoved */
        ModelOptionMoved: {
            /** Items */
            items: components["schemas"]["ModelOptionOut"][];
        };
        /** ModelOptionOut */
        ModelOptionOut: {
            /** Id */
            id: string;
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /** Protocol */
            protocol: string;
            /** Model */
            model: string;
            /** Endpoint */
            endpoint: string | null;
            /** Tag */
            tag: ("recommended" | "usable") | null;
            /** Hint Zh */
            hint_zh: string | null;
            /** Hint En */
            hint_en: string | null;
            /** Hint Ja */
            hint_ja: string | null;
            /** Position */
            position: number;
            /** Is Default */
            is_default: boolean;
            /** Enabled */
            enabled: boolean;
            /** Locked */
            locked: boolean;
            /** Version */
            version: number;
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
        };
        /** ModelOptionPage */
        ModelOptionPage: {
            /** Items */
            items: components["schemas"]["ModelOptionOut"][];
            /** Protocols */
            protocols: {
                [key: string]: string[];
            };
            /** Endpoints */
            endpoints: {
                [key: string]: string;
            };
            /** Addable */
            addable: {
                [key: string]: string[];
            };
            /** Model Pattern */
            model_pattern: string;
            /** Model Max Len */
            model_max_len: number;
            /** Hint Max Len */
            hint_max_len: number;
            /** User Settings Url */
            user_settings_url: string;
        };
        /** ModelOptionUpdateIn */
        ModelOptionUpdateIn: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /** Protocol */
            protocol: string;
            /** Model */
            model: string;
            /** Endpoint */
            endpoint?: string | null;
            /** Tag */
            tag?: ("recommended" | "usable") | null;
            /** Hint Zh */
            hint_zh?: string | null;
            /** Hint En */
            hint_en?: string | null;
            /** Hint Ja */
            hint_ja?: string | null;
            /** Is Default */
            is_default?: boolean;
            /** Enabled */
            enabled?: boolean;
            /** Version */
            version: number;
        };
        /** ModelProfileList */
        ModelProfileList: {
            /** Items */
            items: components["schemas"]["ModelProfileOut"][];
        };
        /** ModelProfileOut */
        ModelProfileOut: {
            /** Id */
            id: string;
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /**
             * Protocol
             * @enum {string}
             */
            protocol: "openai_compatible" | "gemini" | "anthropic" | "whisperx";
            /** Endpoint */
            endpoint: string;
            /** Model */
            model: string;
            /** Has Key */
            has_key: boolean;
            /** Key Mask */
            key_mask: string | null;
            /** Capabilities */
            capabilities: {
                [key: string]: "supported" | "unsupported" | "unknown";
            };
            /** Usable */
            usable: boolean;
            /**
             * Test Status
             * @enum {string}
             */
            test_status: "untested" | "passed" | "failed";
            /** Test Error Code */
            test_error_code: string | null;
            /** Tested At */
            tested_at: string | null;
            /** Retry After S */
            retry_after_s?: number | null;
        };
        /** Ok */
        Ok: {
            /**
             * Ok
             * @default true
             */
            ok: boolean;
        };
        /** OpsAlertOut */
        OpsAlertOut: {
            /** Id */
            id: number;
            /** Key */
            key: string;
            /**
             * Level
             * @enum {string}
             */
            level: "warn" | "alarm";
            /**
             * Peak Level
             * @enum {string}
             */
            peak_level: "warn" | "alarm";
            /**
             * Started At
             * Format: date-time
             */
            started_at: string;
            /** Ended At */
            ended_at: string | null;
            /** Value */
            value: {
                [key: string]: unknown;
            };
            /** Peak */
            peak: {
                [key: string]: unknown;
            };
            /** Mail */
            mail: {
                [key: string]: unknown;
            };
        };
        /** OpsAudioDay */
        OpsAudioDay: {
            /** Day */
            day: string;
            /** Opus */
            opus: number;
            /** Wav */
            wav: number;
        };
        /** OpsBannerOut */
        OpsBannerOut: {
            /** Alerts */
            alerts: components["schemas"]["OpsAlertOut"][];
            /** Refresh S */
            refresh_s: number;
            /** Record Miss Min */
            record_miss_min: number;
        };
        /** OpsInflight */
        OpsInflight: {
            /** N */
            n: number;
            /** Max */
            max: number;
            /** Cap */
            cap: number;
        };
        /** OpsOut */
        OpsOut: {
            /**
             * Now
             * Format: date-time
             */
            now: string;
            /**
             * End
             * Format: date-time
             */
            end: string;
            /** Has Data */
            has_data: boolean;
            window: components["schemas"]["OpsWindow"];
            inflight: components["schemas"]["OpsInflight"];
            workers: components["schemas"]["OpsWorkers"];
            /** Levels */
            levels: {
                [key: string]: "warn" | "alarm";
            };
            /** Alerts */
            alerts: components["schemas"]["OpsAlertOut"][];
            /** History */
            history: components["schemas"]["OpsAlertOut"][];
            /** Recipients */
            recipients: number;
            series: components["schemas"]["OpsSeries"];
            /** Audio Days */
            audio_days: components["schemas"]["OpsAudioDay"][];
            rules: components["schemas"]["OpsRules"];
        };
        /** OpsRules */
        OpsRules: {
            /** Window S */
            window_s: number;
            /** Min Samples */
            min_samples: number;
            /** Queue95 */
            queue95: number[];
            /** Queue99 */
            queue99: number[];
            /** Api95 */
            api95: number[];
            /** Push95 */
            push95: number[];
            /** Inflight Warn Pct */
            inflight_warn_pct: number;
            /** Record Miss Min */
            record_miss_min: number;
            /** Mail Gap S */
            mail_gap_s: number;
            /** Every S */
            every_s: number;
            /** Dead S */
            dead_s: number;
            /** Per Worker */
            per_worker: number;
            /** Usd Per Gb */
            usd_per_gb: number;
            /** Refresh S */
            refresh_s: number;
            /** Timezone */
            timezone: string;
            /** Slow Top N */
            slow_top_n: number;
        };
        /** OpsSeries */
        OpsSeries: {
            /** Labels */
            labels: string[];
            /** Q95 */
            q95: (number | null)[];
            /** Q99 */
            q99: (number | null)[];
            /** Api */
            api: (number | null)[];
            /** Push */
            push: (number | null)[];
            /** Inflight */
            inflight: (number | null)[];
            /** Cap */
            cap: (number | null)[];
            /** Audio */
            audio: number[];
        };
        /** OpsSlow */
        OpsSlow: {
            /** N */
            n: number;
            /** P50 */
            p50: number | null;
            /** P95 */
            p95: number | null;
            /** P99 */
            p99: number | null;
            /** Ep */
            ep: string;
        };
        /** OpsStat */
        OpsStat: {
            /** N */
            n: number;
            /** P50 */
            p50: number | null;
            /** P95 */
            p95: number | null;
            /** P99 */
            p99: number | null;
        };
        /** OpsWindow */
        OpsWindow: {
            queue: components["schemas"]["OpsStat"];
            /** Kinds */
            kinds: {
                [key: string]: components["schemas"]["OpsStat"];
            };
            api: components["schemas"]["OpsStat"];
            push: components["schemas"]["OpsStat"];
            /** Slow */
            slow: components["schemas"]["OpsSlow"][];
        };
        /** OpsWorker */
        OpsWorker: {
            /** Id */
            id: string;
            /** Host */
            host: string;
            /** Ago S */
            ago_s: number;
            /**
             * State
             * @enum {string}
             */
            state: "ok" | "bad" | "replaced";
            inflight: components["schemas"]["OpsWorkerInflight"] | null;
        };
        /** OpsWorkerInflight */
        OpsWorkerInflight: {
            /** N */
            n: number;
            /** Cap */
            cap: number;
        };
        /** OpsWorkers */
        OpsWorkers: {
            /**
             * State
             * @enum {string}
             */
            state: "ok" | "bad" | "none";
            /** Ago S */
            ago_s: number | null;
            /** Every S */
            every_s: number;
            /** Dead S */
            dead_s: number;
            /** Workers */
            workers: components["schemas"]["OpsWorker"][];
        };
        /**
         * OtherVersion
         * @description ISS-258：这个视频你自己其他设置的一份字幕（面板列表里的一行，一种设置一行）
         */
        OtherVersion: {
            /** Id */
            id: string;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["SavedDomain"];
            /** Source Language */
            source_language: string;
            /** Detected Source Language */
            detected_source_language?: string | null;
            /** Switch Source */
            switch_source: string;
            /**
             * Status
             * @enum {string}
             */
            status: "in_progress" | "complete" | "partial";
            /** Created At */
            created_at: string;
        };
        /** OverlayStyle */
        OverlayStyle: {
            /**
             * Font Scale
             * @default 1
             */
            font_scale: number;
            /**
             * Width Pct
             * @default 100
             */
            width_pct: number;
            /**
             * Opacity Pct
             * @default 100
             */
            opacity_pct: number;
            /**
             * Offset Ms
             * @default 0
             */
            offset_ms: number;
        };
        /** PasswordIn */
        PasswordIn: {
            /** Current Password */
            current_password: string;
            /** New Password */
            new_password: string;
        };
        /** PlaybackIn */
        PlaybackIn: {
            /** Position Ms */
            position_ms: number;
            /** Rate */
            rate: number;
            /** Epoch */
            epoch: number;
            /** Prefetch Failure */
            prefetch_failure?: ("timeout" | "page_interrupted" | "seek_back" | "no_track" | "error") | null;
            /** Waiting */
            waiting?: boolean;
        };
        /** PlaybackOut */
        PlaybackOut: {
            /** Accepted */
            accepted: boolean;
            /** Playback */
            playback: {
                [key: string]: unknown;
            };
        };
        /** Preferences */
        Preferences: {
            /** Ui Language */
            ui_language?: ("zh" | "en" | "ja") | null;
            /** Default Target Language */
            default_target_language?: string | null;
            /** Default Domain */
            default_domain?: string | null;
            /** Default Bilingual */
            default_bilingual?: boolean | null;
            /** Overlay Styles */
            overlay_styles?: {
                [key: string]: components["schemas"]["OverlayStyle"];
            } | null;
            /** Subtitle Buffering */
            subtitle_buffering?: boolean | null;
        };
        /** PriceAddIn */
        PriceAddIn: {
            /** Usd In */
            usd_in?: number | null;
            /** Usd Out */
            usd_out?: number | null;
            /** Usd Minute */
            usd_minute?: number | null;
            /** Min Seconds */
            min_seconds?: number | null;
            /** Version */
            version: number;
            /** Provider Id */
            provider_id: string;
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translate" | "asr";
            /** Model */
            model: string;
        };
        /** PriceApplyIn */
        PriceApplyIn: {
            /** Version */
            version: number;
            /** Token */
            token: string;
            /** Price Ids */
            price_ids: string[];
        };
        /** PriceCurrent */
        PriceCurrent: {
            /** Usd In */
            usd_in: number | null;
            /** Usd Out */
            usd_out: number | null;
            /** Usd Minute */
            usd_minute: number | null;
            /** Min Seconds */
            min_seconds: number;
            /** Start */
            start: string | null;
            /**
             * Source
             * @enum {string}
             */
            source: "official" | "manual";
            /**
             * Updated At
             * Format: date-time
             */
            updated_at: string;
        };
        /** PriceEditIn */
        PriceEditIn: {
            /** Usd In */
            usd_in?: number | null;
            /** Usd Out */
            usd_out?: number | null;
            /** Usd Minute */
            usd_minute?: number | null;
            /** Min Seconds */
            min_seconds?: number | null;
            /** Version */
            version: number;
            next?: components["schemas"]["PriceValsIn"] | null;
        };
        /** PriceFetchOut */
        PriceFetchOut: {
            /** Version */
            version: number;
            /** Token */
            token: string;
            /** Rows */
            rows: components["schemas"]["PriceFetchRow"][];
            /** Failed */
            failed: string[];
            /** Not Found */
            not_found: components["schemas"]["PriceNotFound"][];
            /** Unchanged */
            unchanged: number;
            /** All Failed */
            all_failed: boolean;
        };
        /** PriceFetchRow */
        PriceFetchRow: {
            /** Price Id */
            price_id: string;
            /** Provider */
            provider: string;
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translate" | "asr";
            /** Model */
            model: string;
            now: components["schemas"]["PriceVals"];
            official: components["schemas"]["PriceVals"];
            next_now: components["schemas"]["PriceNext"] | null;
            next_official: components["schemas"]["PriceNext"] | null;
            /** Odd */
            odd: boolean;
        };
        /** PriceItem */
        PriceItem: {
            /** Id */
            id: string;
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translate" | "asr";
            /** Model */
            model: string;
            current: components["schemas"]["PriceCurrent"];
            next: components["schemas"]["PriceNext"] | null;
        };
        /** PriceNext */
        PriceNext: {
            /** Usd In */
            usd_in: number | null;
            /** Usd Out */
            usd_out: number | null;
            /** Usd Minute */
            usd_minute: number | null;
            /**
             * Start
             * Format: date
             */
            start: string;
        };
        /** PriceNotFound */
        PriceNotFound: {
            /** Provider */
            provider: string;
            /** Model */
            model: string;
        };
        /** PriceProviderOut */
        PriceProviderOut: {
            /** Id */
            id: string;
            /** Name */
            name: string;
            /** Source Url */
            source_url: string;
            /** Fetchable */
            fetchable: boolean;
            /** Prices */
            prices: components["schemas"]["PriceItem"][];
        };
        /** PriceRates */
        PriceRates: {
            /** Usd To */
            usd_to: {
                [key: string]: number;
            };
            /**
             * Date
             * Format: date
             */
            date: string;
            /** Source */
            source: string | null;
        };
        /** PriceTable */
        PriceTable: {
            /** Version */
            version: number;
            rates: components["schemas"]["PriceRates"];
            /** Providers */
            providers: components["schemas"]["PriceProviderOut"][];
        };
        /** PriceTableMeta */
        PriceTableMeta: {
            /** Version */
            version: number;
            rates: components["schemas"]["PriceRates"];
            /** Providers */
            providers: components["schemas"]["PriceProviderOut"][];
            /** Model Pattern */
            model_pattern: string;
            /** Model Max Len */
            model_max_len: number;
            /** Price Max */
            price_max: number;
            /** Min Seconds Max */
            min_seconds_max: number;
        };
        /** PriceVals */
        PriceVals: {
            /** Usd In */
            usd_in: number | null;
            /** Usd Out */
            usd_out: number | null;
            /** Usd Minute */
            usd_minute: number | null;
        };
        /** PriceValsIn */
        PriceValsIn: {
            /** Usd In */
            usd_in?: number | null;
            /** Usd Out */
            usd_out?: number | null;
            /** Usd Minute */
            usd_minute?: number | null;
            /** Min Seconds */
            min_seconds?: number | null;
        };
        /** ProbeEvidence */
        ProbeEvidence: {
            /** Is Live */
            is_live?: boolean;
            /**
             * Playable
             * @enum {string}
             */
            playable?: "ok" | "restricted" | "unknown";
            /** Captions Known */
            captions_known?: boolean;
            /** Caption Tracks */
            caption_tracks?: components["schemas"]["CaptionTrack"][];
        };
        /** ProbeOut */
        ProbeOut: {
            /**
             * Status
             * @enum {string}
             */
            status: "not_probed" | "probed";
            /**
             * Human Caption
             * @enum {string}
             */
            human_caption: "available" | "unavailable" | "unknown";
            /** Human Caption Languages */
            human_caption_languages: string[];
            /**
             * Video Audio
             * @enum {string}
             */
            video_audio: "available" | "unavailable" | "unknown";
            /** Platform Auto Languages */
            platform_auto_languages: string[];
            /** Source Path */
            source_path: ("human_caption" | "platform_auto" | "audio") | null;
            /** Unavailable Reason */
            unavailable_reason: ("live" | "restricted" | "too_long") | null;
            /** Max Duration Ms */
            max_duration_ms: number;
        };
        /** ProfileInput */
        ProfileInput: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translation" | "asr";
            /**
             * Protocol
             * @enum {string}
             */
            protocol: "openai_compatible" | "gemini" | "anthropic" | "whisperx";
            /** Endpoint */
            endpoint: string;
            /** Model */
            model: string;
            /** Api Key */
            api_key?: string | null;
        };
        /** RatesIn */
        RatesIn: {
            /** Version */
            version: number;
            /** Cny */
            cny: number;
            /** Jpy */
            jpy: number;
            /**
             * Date
             * Format: date
             */
            date: string;
        };
        /** RedirectUrl */
        RedirectUrl: {
            /** Redirect Url */
            redirect_url: string;
        };
        /** RefreshIn */
        RefreshIn: {
            /** Refresh Token */
            refresh_token: string;
        };
        /** RegisterIn */
        RegisterIn: {
            /** Captcha Id */
            captcha_id: string;
            /** Captcha Answer */
            captcha_answer: string;
            /** Email */
            email: string;
            /** Password */
            password: string;
            /** Terms Version */
            terms_version: string;
            /** Ui Language */
            ui_language?: string | null;
            /** Signup Via */
            signup_via?: unknown;
            /** Acquisition */
            acquisition?: unknown;
        };
        /** RegisterOut */
        RegisterOut: {
            user: components["schemas"]["Me"];
            /** Notice Sent */
            notice_sent: boolean;
        };
        /** ReleaseNotesIn */
        ReleaseNotesIn: {
            /** Zh */
            zh?: string;
            /** En */
            en?: string;
            /** Ja */
            ja?: string;
        };
        /** ReleaseOut */
        ReleaseOut: {
            /** Version */
            version: string;
            /** Date */
            date: string;
            /** Size Bytes */
            size_bytes: number;
            /** Sha256 */
            sha256: string;
            /** Downloads */
            downloads: number;
            /** Notes */
            notes: {
                [key: string]: string;
            };
            /** Current */
            current: boolean;
            /** Published By */
            published_by: string | null;
        };
        /** ReleasePage */
        ReleasePage: {
            current: components["schemas"]["ReleaseOut"] | null;
            /** Current File Ok */
            current_file_ok: boolean;
            /** History */
            history: components["schemas"]["ReleaseOut"][];
            /** Version */
            version: number;
            rules: components["schemas"]["ReleaseRules"];
        };
        /** ReleasePublishIn */
        ReleasePublishIn: {
            notes: components["schemas"]["ReleaseNotesIn"];
            /** Version */
            version: number;
        };
        /** ReleaseRules */
        ReleaseRules: {
            /** Max Mb */
            max_mb: number;
            /** Notes Max */
            notes_max: number;
            /** Pending Hours */
            pending_hours: number;
        };
        /** ReleaseUploadOut */
        ReleaseUploadOut: {
            /** Upload Id */
            upload_id: string;
            /** Version */
            version: string;
            /** Size Bytes */
            size_bytes: number;
            /** Sha256 */
            sha256: string;
            /** Current Version */
            current_version: string | null;
        };
        /** ResetCheckOut */
        ResetCheckOut: {
            /** Email */
            email: string;
        };
        /** ResetConfirmIn */
        ResetConfirmIn: {
            /** Token */
            token: string;
            /** Password */
            password: string;
        };
        /** ResetRequestIn */
        ResetRequestIn: {
            /** Captcha Id */
            captcha_id: string;
            /** Captcha Answer */
            captcha_answer: string;
            /** Email */
            email: string;
            /** Ui Language */
            ui_language?: string | null;
        };
        /** ResetSent */
        ResetSent: {
            /**
             * Sent
             * @constant
             */
            sent: true;
        };
        /** ResetTokenIn */
        ResetTokenIn: {
            /** Token */
            token: string;
        };
        /** ResolveOut */
        ResolveOut: {
            video: components["schemas"]["VideoOut"];
            probe: components["schemas"]["ProbeOut"];
        };
        /** ReuseIn */
        ReuseIn: {
            video_meta?: components["schemas"]["VideoMeta"];
        };
        /**
         * ReuseOut
         * @description 加载别人共享的字幕（F11.2）：我资料库里“来自共享”那一项与这份字幕的说明
         */
        ReuseOut: {
            /** Library Item Id */
            library_item_id: string;
            version: components["schemas"]["SavedVersion"];
        };
        /** RoleIn */
        RoleIn: {
            /** Name */
            name: string;
            /** Menus */
            menus: string[];
        };
        /** RoleList */
        RoleList: {
            /** Items */
            items: components["schemas"]["RoleOut"][];
        };
        /** RoleOut */
        RoleOut: {
            /** Id */
            id: string;
            /** Name */
            name: string;
            /** Is Super */
            is_super: boolean;
            /** Menus */
            menus: string[];
            /** Admins */
            admins: string[];
            /** Version */
            version: number;
            /**
             * Created At
             * Format: date-time
             */
            created_at: string;
        };
        /** RoleRef */
        RoleRef: {
            /** Id */
            id: string;
            /** Name */
            name: string;
            /** Is Super */
            is_super: boolean;
        };
        /** RoleUpdateIn */
        RoleUpdateIn: {
            /** Name */
            name: string;
            /** Menus */
            menus: string[];
            /** Version */
            version: number;
        };
        /** SavedDomain */
        SavedDomain: {
            /** Id */
            id: string;
            /** Custom Text */
            custom_text: string | null;
        };
        /** SavedSourceCue */
        SavedSourceCue: {
            /** Start Ms */
            start_ms: number;
            /** End Ms */
            end_ms: number;
            /** Text */
            text: string;
        };
        /** SavedVersion */
        SavedVersion: {
            /** Id */
            id: string;
            /** Video Id */
            video_id: string;
            /**
             * Status
             * @enum {string}
             */
            status: "in_progress" | "complete" | "partial";
            /** Source Language */
            source_language: string;
            /** Target Language */
            target_language: string;
            domain: components["schemas"]["SavedDomain"];
            /** Created At */
            created_at: string;
            /** Total Cues */
            total_cues: number;
            /** Untranslated Cues */
            untranslated_cues: number;
            /**
             * Refused Cues
             * @default 0
             */
            refused_cues: number;
            /** Stopped */
            stopped: boolean;
            /** Simulated */
            simulated: boolean;
            /** Library Item Id */
            library_item_id: string | null;
            /** Source Kind */
            source_kind?: ("human_caption" | "platform_auto" | "audio") | null;
            /**
             * Origin
             * @default mine
             * @enum {string}
             */
            origin: "mine" | "shared";
            coverage: components["schemas"]["LibraryCoverage"];
            /** Missing */
            missing: [
                number,
                number | null
            ][];
            /** Updated At */
            updated_at: string;
        };
        /** SavedVideo */
        SavedVideo: {
            /** Id */
            id: string;
            /**
             * Platform
             * @enum {string}
             */
            platform: "youtube" | "x";
            /** Platform Video Id */
            platform_video_id: string;
            /** Canonical Url */
            canonical_url: string;
        };
        /**
         * SegmentIn
         * @description 插件切好的一段（S3 D4）
         */
        SegmentIn: {
            /** Epoch */
            epoch: number;
            /** Seq */
            seq: number;
            /**
             * Source
             * @enum {string}
             */
            source: "a" | "b" | "c";
            /** Start Frame */
            start_frame: number;
            /** End Frame */
            end_frame: number;
            /** Audio Start Frame */
            audio_start_frame?: number | null;
            /**
             * Format
             * @enum {string}
             */
            format: "opus" | "wav" | "silent";
            /** Audio */
            audio?: string | null;
            /** Sha256 */
            sha256?: string | null;
            /** Anchors */
            anchors?: components["schemas"]["Anchor"][];
            /** Gap Ms */
            gap_ms?: number;
            /** Idle Ms */
            idle_ms?: number | null;
        };
        /**
         * SelfHostedAsrSpec
         * @description 说明页“自建语音识别服务的格式”里的数字（ISS-126）：都是代码里实际用的值。
         */
        SelfHostedAsrSpec: {
            /** Sample Rate */
            sample_rate: number;
            /** In Flight */
            in_flight: number;
            /** Time Slack S */
            time_slack_s: number;
            /** No Speech Prob */
            no_speech_prob: number;
            /** Avg Logprob */
            avg_logprob: number;
            /** Language Max */
            language_max: number;
            /** Max Attempts */
            max_attempts: number;
            /** Timeout S */
            timeout_s: number;
            /** Test Timeout S */
            test_timeout_s: number;
            /** Ports */
            ports: number[];
            /** Probe S */
            probe_s: number;
        };
        /**
         * SentenceEditOut
         * @description 保存 / 恢复一句的译文（F10.8）：这一句的新样子与这份字幕的覆盖情况（补写后完整度可能变）
         */
        SentenceEditOut: {
            line: components["schemas"]["TimelineLine"] | null;
            coverage: components["schemas"]["LibraryCoverage"];
            /** Continue At Ms */
            continue_at_ms: number | null;
        };
        /** SentenceIn */
        SentenceIn: {
            /** Target Text */
            target_text: string;
        };
        /** SharingIn */
        SharingIn: {
            /** Enabled */
            enabled: boolean;
        };
        /**
         * SharingOut
         * @description 开启 / 撤销共享（F11.1）：这一份的最新状态与各分类数量
         */
        SharingOut: {
            entry: components["schemas"]["LibraryEntry"];
            counts: components["schemas"]["LibraryCounts"];
        };
        /** SnapshotOut */
        SnapshotOut: {
            job: components["schemas"]["JobOut"];
            /**
             * Simulated
             * @default false
             */
            simulated: boolean;
            /** Last Event Seq */
            last_event_seq: number;
            /** Cues */
            cues: components["schemas"]["CueOut"][];
            /** Failed Ranges */
            failed_ranges: number[][];
        };
        /** SourceLanguageIn */
        SourceLanguageIn: {
            /** Language */
            language?: string | null;
        };
        /** SourceTrackIn */
        SourceTrackIn: {
            /**
             * Platform
             * @enum {string}
             */
            platform: "youtube" | "x";
            /** Language */
            language: string;
            /**
             * Kind
             * @enum {string}
             */
            kind: "manual" | "auto";
            /** Auto Translated */
            auto_translated?: boolean;
            /** Label */
            label?: string;
            /** Cues */
            cues: components["schemas"]["CueIn"][];
        };
        /** SourceTrackOut */
        SourceTrackOut: {
            /** Accepted */
            accepted: boolean;
            job: components["schemas"]["JobOut"];
        };
        /** TermsIn */
        TermsIn: {
            /** Version */
            version: string;
        };
        /** TermsState */
        TermsState: {
            /** Accepted Version */
            accepted_version: string | null;
            /** Current Version */
            current_version: string;
        };
        /** TimelineLine */
        TimelineLine: {
            /**
             * Kind
             * @enum {string}
             */
            kind: "cue" | "failed" | "silent" | "gap";
            /** Start Ms */
            start_ms: number;
            /** End Ms */
            end_ms: number;
            /** Cue Id */
            cue_id: string | null;
            /** Source Text */
            source_text: string;
            /** Target Text */
            target_text: string;
            /** Cue Ids */
            cue_ids: string[];
            /** Edited */
            edited: boolean;
            /** Machine Text */
            machine_text: string | null;
        };
        /** TimelineOut */
        TimelineOut: {
            /** Lines */
            lines: components["schemas"]["TimelineLine"][];
            /** Offset */
            offset: number;
            /** Total */
            total: number;
            /** Cue Index */
            cue_index: number | null;
        };
        /** UsageCurrency */
        UsageCurrency: {
            /** Code */
            code: string;
            /** Decimals */
            decimals: number;
        };
        /** UsageMaybe */
        UsageMaybe: {
            /** Calls */
            calls: number;
            /** Usd */
            usd: number | null;
            /** No Usage */
            no_usage: number;
            /** No Price */
            no_price: number;
            /** Prices */
            prices: components["schemas"]["UsageMaybePrice"][];
        };
        /** UsageMaybePrice */
        UsageMaybePrice: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translate" | "asr";
            /** Model */
            model: string | null;
            price: components["schemas"]["UsagePrice"];
        };
        /** UsagePrice */
        UsagePrice: {
            /** Usd In */
            usd_in: number | null;
            /** Usd Out */
            usd_out: number | null;
            /** Usd Minute */
            usd_minute: number | null;
            /** Min Seconds */
            min_seconds: number;
        };
        /** UsageRow */
        UsageRow: {
            /**
             * Purpose
             * @enum {string}
             */
            purpose: "translate" | "asr";
            /** Model */
            model: string | null;
            /** Tokens In */
            tokens_in: number;
            /** Tokens Out */
            tokens_out: number;
            /** Audio Ms */
            audio_ms: number;
            /** Self Hosted */
            self_hosted: boolean;
            /** Priced */
            priced: boolean;
            /** Usd */
            usd: number | null;
            price: components["schemas"]["UsagePrice"] | null;
        };
        /** UserEnvelope */
        UserEnvelope: {
            user: components["schemas"]["Me"];
        };
        /** VersionCuesOut */
        VersionCuesOut: {
            version: components["schemas"]["SavedVersion"];
            video: components["schemas"]["SavedVideo"];
            /** Cues */
            cues: components["schemas"]["CueOut"][];
            /** Source */
            source: components["schemas"]["SavedSourceCue"][];
        };
        /** VersionIn */
        VersionIn: {
            /** Version */
            version: number;
        };
        /**
         * VersionUsage
         * @description 用了多少与参考花费（F10.9）：价格、汇率与各界面语言的货币都来自后台数据库价格表（F18.5），网站只负责显示。
         *     rows、usd_total 只算已确认收费（A3b 起；以前含结果不确定的调用）；可能收费在 maybe 单独给，确认未收费不给
         */
        VersionUsage: {
            /**
             * State
             * @enum {string}
             */
            state: "detail" | "none" | "empty" | "shared";
            /** Runs */
            runs: number;
            /** Rows */
            rows: components["schemas"]["UsageRow"][];
            /** Usd Total */
            usd_total: number | null;
            /** Has Unpriced */
            has_unpriced: boolean;
            maybe: components["schemas"]["UsageMaybe"];
            /** Prices Updated */
            prices_updated: string;
            /** Rates Date */
            rates_date: string;
            /** Rates */
            rates: {
                [key: string]: number;
            };
            /** Currencies */
            currencies: {
                [key: string]: components["schemas"]["UsageCurrency"];
            };
        };
        /** VideoMeta */
        VideoMeta: {
            /** Title */
            title?: string;
            /** Author */
            author?: string;
            /** Cover Url */
            cover_url?: string | null;
            /** Duration Ms */
            duration_ms?: number | null;
        };
        /** VideoOut */
        VideoOut: {
            /** Id */
            id: string;
            /**
             * Platform
             * @enum {string}
             */
            platform: "youtube" | "x";
            /** Platform Video Id */
            platform_video_id: string;
            /** Media Variant */
            media_variant: string;
            /** Canonical Url */
            canonical_url: string;
            /** Duration Ms */
            duration_ms: number | null;
        };
        /** VideoResolve */
        VideoResolve: {
            /**
             * Platform
             * @enum {string}
             */
            platform: "youtube" | "x";
            /** Platform Video Id */
            platform_video_id: string;
            /** Media Variant */
            media_variant?: string;
            /** Post Id */
            post_id?: string | null;
            /** Duration Ms */
            duration_ms?: number | null;
            probe?: components["schemas"]["ProbeEvidence"] | null;
        };
        /** WatchIn */
        WatchIn: {
            /** Video Id */
            video_id: string;
            /** Position Ms */
            position_ms: number;
            /** Library Item Id */
            library_item_id?: string | null;
        };
        /** WatchItem */
        WatchItem: {
            /** Version Id */
            version_id: string;
            /** Seconds */
            seconds: number;
        };
        /** WatchReportIn */
        WatchReportIn: {
            /** Report Id */
            report_id: string;
            /** Items */
            items: components["schemas"]["WatchItem"][];
        };
        /** WatchReportOut */
        WatchReportOut: {
            /** Recorded S */
            recorded_s: number;
        };
        /** WorkerStatus */
        WorkerStatus: {
            /**
             * State
             * @enum {string}
             */
            state: "ok" | "bad" | "none";
            /** Ago S */
            ago_s: number | null;
            /** Every S */
            every_s: number;
            /** Dead S */
            dead_s: number;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    health_api_v1_health_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Health"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    auth_rules_api_v1_auth_rules_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuthRules"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    get_captcha_api_v1_auth_captcha_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptchaOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    register_api_v1_auth_register_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RegisterIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RegisterOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    password_login_api_v1_auth_login_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["LoginIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["UserEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    password_reset_request_api_v1_auth_password_reset_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ResetRequestIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ResetSent"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    password_reset_check_api_v1_auth_password_reset_check_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ResetTokenIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ResetCheckOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    password_reset_confirm_api_v1_auth_password_reset_confirm_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ResetConfirmIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    google_start_api_v1_auth_google_start_get: {
        parameters: {
            query?: {
                return_to?: string;
                lang?: string | null;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    google_callback_api_v1_auth_google_callback_get: {
        parameters: {
            query?: {
                code?: string;
                state?: string;
                error?: string | null;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_code_api_v1_auth_extension_code_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ExtCodeIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExtensionCode"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_exchange_api_v1_auth_extension_exchange_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ExtExchangeIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExtensionTokens"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    refresh_api_v1_auth_refresh_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RefreshIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExtensionTokens"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_revoke_api_v1_auth_extension_revoke_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RefreshIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    logout_api_v1_auth_logout_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    me_api_v1_me_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    delete_me_api_v1_me_delete: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeleteMeIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    me_password_api_v1_me_password_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MePasswordIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    get_prefs_api_v1_me_preferences_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Preferences"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    patch_prefs_api_v1_me_preferences_patch: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Preferences"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Preferences"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    accept_terms_api_v1_me_terms_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TermsIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    legal_api_v1_legal_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LegalOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    link_google_api_v1_me_identities_google_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["LinkIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RedirectUrl"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    unlink_api_v1_me_identities__identity_id__delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                identity_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Me"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    last_watched_api_v1_me_last_watched_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LastWatchedOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    list_library_api_v1_library_get: {
        parameters: {
            query?: {
                tab?: "all" | "partial" | "shared_by_me" | "shared_with_me";
                q?: string;
                platform?: ("youtube" | "x") | null;
                target_language?: string | null;
                completeness?: ("complete" | "partial") | null;
                cursor?: string | null;
                limit?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LibraryOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_detail_api_v1_library__item_id__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LibraryDetail"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_delete_api_v1_library__item_id__delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LibraryDeleteOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_delete_video_api_v1_library_videos__video_id__delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                video_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LibraryDeleteOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_timeline_api_v1_library__item_id__timeline_get: {
        parameters: {
            query?: {
                offset?: number;
                limit?: number;
                cue_id?: string | null;
            };
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TimelineOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_export_api_v1_library__item_id__export_get: {
        parameters: {
            query?: {
                format?: "srt" | "txt";
                lang?: "zh" | "en" | "ja";
            };
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExportOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_sentence_save_api_v1_library__item_id__sentences__sentence_id__put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
                sentence_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SentenceIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SentenceEditOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_sentence_restore_api_v1_library__item_id__sentences__sentence_id__edit_delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
                sentence_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SentenceEditOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_sharing_api_v1_library__item_id__sharing_put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SharingIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SharingOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    library_source_language_api_v1_library__item_id__source_language_put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                item_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SourceLanguageIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LibraryEntry"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    watch_progress_api_v1_watch_progress_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WatchIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    list_profiles_api_v1_model_profiles_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelProfileList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    save_profile_api_v1_model_profiles_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ProfileInput"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelProfileOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    delete_key_api_v1_model_profiles__profile_id__key_delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelProfileOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    delete_profile_api_v1_model_profiles__profile_id__delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    test_profile_api_v1_model_profiles__profile_id__test_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                profile_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelProfileOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    languages_api_v1_languages_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["LanguageList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    domains_api_v1_domains_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DomainList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    self_hosted_asr_spec_api_v1_asr_self_hosted_spec_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SelfHostedAsrSpec"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    model_options_api_v1_model_options_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelChoiceList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_latest_api_v1_extension_latest_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExtensionLatest"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_download_api_v1_extension_download_get: {
        parameters: {
            query?: {
                ref?: string | null;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            302: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_file_api_v1_extension_files__name__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                name: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/zip": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    extension_installs_api_v1_extension_installs_post: {
        parameters: {
            query?: never;
            header?: {
                authorization?: string | null;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["InstallIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    usage_watch_api_v1_usage_watch_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["WatchReportIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["WatchReportOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    resolve_video_api_v1_videos_resolve_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VideoResolve"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ResolveOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    list_jobs_api_v1_jobs_get: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string | null;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    create_job_api_v1_jobs_post: {
        parameters: {
            query?: never;
            header: {
                "Idempotency-Key": string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["JobCreate"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobCreateOut"];
                };
            };
            /** @description Created */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobCreateOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    get_job_api_v1_jobs__job_id__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    get_snapshot_api_v1_jobs__job_id__snapshot_get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SnapshotOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    playback_api_v1_jobs__job_id__playback_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PlaybackIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PlaybackOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    source_track_upload_api_v1_jobs__job_id__source_track_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SourceTrackIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["SourceTrackOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    audio_segment_api_v1_jobs__job_id__audio_segments_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SegmentIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AudioSegmentOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    audio_chunk_api_v1_jobs__job_id__audio_chunks_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 不再接收（旧方式） */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    capture_end_api_v1_jobs__job_id__capture_end_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CaptureEndIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    cancel_api_v1_jobs__job_id__cancel_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    resume_api_v1_jobs__job_id__resume_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["JobOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    subtitle_matches_api_v1_subtitle_matches_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MatchIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MatchOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    version_reuse_api_v1_subtitle_versions__version_id__reuse_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                version_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ReuseIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReuseOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    version_cues_api_v1_subtitle_versions__version_id__cues_get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                version_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["VersionCuesOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    job_events_api_v1_jobs__job_id__events_get: {
        parameters: {
            query?: {
                after?: number | null;
            };
            header?: {
                "Last-Event-ID"?: string | null;
            };
            path: {
                job_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_rules_api_v1_admin_rules_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminRules"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_captcha_api_v1_admin_captcha_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CaptchaOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_login_api_v1_admin_auth_login_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdminLoginIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminMeEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_logout_api_v1_admin_auth_logout_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_me_api_v1_admin_me_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminMeEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_change_password_api_v1_admin_me_password_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PasswordIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminMeEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_ping_api_v1_admin_me_ping_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admin_denied_api_v1_admin_audit_denied_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["DeniedIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_list_api_v1_admin_admins_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_create_api_v1_admin_admins_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdminCreateIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminWithPassword"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_roles_api_v1_admin_admins__admin_id__roles_put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                admin_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AdminRolesIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_reset_api_v1_admin_admins__admin_id__reset_password_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                admin_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VersionIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminWithPassword"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_disable_api_v1_admin_admins__admin_id__disable_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                admin_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VersionIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    admins_enable_api_v1_admin_admins__admin_id__enable_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                admin_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VersionIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    roles_list_api_v1_admin_roles_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleList"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    roles_create_api_v1_admin_roles_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoleIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    roles_update_api_v1_admin_roles__role_id__put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                role_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoleUpdateIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    roles_delete_api_v1_admin_roles__role_id__delete: {
        parameters: {
            query: {
                version: number;
            };
            header?: never;
            path: {
                role_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    audit_list_api_v1_admin_audit_get: {
        parameters: {
            query?: {
                admin_id?: string | null;
                action?: string | null;
                from?: string | null;
                to?: string | null;
                page?: number;
                page_size?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AuditPage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    users_list_api_v1_admin_users_get: {
        parameters: {
            query?: {
                q?: string | null;
                status?: ("active" | "mustChange" | "disabled") | null;
                page?: number;
                page_size?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EndUserPage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    users_detail_api_v1_admin_users__user_id__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EndUserEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    users_disable_api_v1_admin_users__user_id__disable_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EndUserEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    users_enable_api_v1_admin_users__user_id__enable_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EndUserEnvelope"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    users_reset_api_v1_admin_users__user_id__reset_password_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                user_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["EndUserWithPassword"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_videos_api_v1_admin_content_videos_get: {
        parameters: {
            query?: {
                tab?: "all" | "public";
                q?: string | null;
                kind?: ("private" | "shared" | "public") | null;
                done?: ("complete" | "partial") | null;
                owner?: string | null;
                page?: number;
                page_size?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentVideoPage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_public_stats_api_v1_admin_content_public_stats_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentPublicStats"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_video_api_v1_admin_content_videos__video_id__get: {
        parameters: {
            query?: {
                page?: number;
                page_size?: number;
            };
            header?: never;
            path: {
                video_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentVideoDetail"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_version_api_v1_admin_content_versions__version_id__get: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                version_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentVersionDetail"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_lines_api_v1_admin_content_versions__version_id__lines_get: {
        parameters: {
            query?: {
                offset?: number;
            };
            header?: never;
            path: {
                version_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentLines"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    content_delete_api_v1_admin_content_delete_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ContentDeleteIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ContentDeleteOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    models_list_api_v1_admin_models_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelOptionPage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    models_create_api_v1_admin_models_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ModelOptionIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelOptionOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    models_update_api_v1_admin_models__option_id__put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                option_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ModelOptionUpdateIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelOptionOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    models_enabled_api_v1_admin_models__option_id__enabled_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                option_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ModelEnabledIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelOptionOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    models_move_api_v1_admin_models__option_id__move_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                option_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ModelMoveIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelOptionMoved"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    usage_report_api_v1_admin_usage_report_get: {
        parameters: {
            query?: {
                days?: number;
                by?: "day" | "user" | "model";
                page?: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AdminUsageReport"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_list_api_v1_admin_prices_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTableMeta"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_add_api_v1_admin_prices_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PriceAddIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTable"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_rates_api_v1_admin_prices_rates_put: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RatesIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTable"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_fetch_api_v1_admin_prices_fetch_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceFetchOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_apply_api_v1_admin_prices_apply_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PriceApplyIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTable"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_edit_api_v1_admin_prices__price_id__put: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                price_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PriceEditIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTable"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    prices_delete_api_v1_admin_prices__price_id__delete: {
        parameters: {
            query: {
                version: number;
            };
            header?: never;
            path: {
                price_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PriceTable"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    mail_get_api_v1_admin_config_mail_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MailSettingsOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    mail_save_api_v1_admin_config_mail_put: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MailSaveIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MailSettingsOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    mail_reset_api_v1_admin_config_mail_delete: {
        parameters: {
            query: {
                version: number;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MailSettingsOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    mail_test_api_v1_admin_config_mail_test_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["MailTestIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MailTestOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    ops_get_api_v1_admin_ops_get: {
        parameters: {
            query?: {
                range?: "1h" | "24h" | "7d";
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpsOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    ops_alerts_api_v1_admin_ops_alerts_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OpsBannerOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    release_get_api_v1_admin_release_get: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReleasePage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    release_upload_api_v1_admin_release_upload_post: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/zip": string;
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReleaseUploadOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    release_publish_api_v1_admin_release_uploads__upload_id__publish_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                upload_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ReleasePublishIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReleasePage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    release_cancel_api_v1_admin_release_uploads__upload_id__delete: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                upload_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Ok"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    release_rollback_api_v1_admin_release_versions__target__rollback_post: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                target: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["VersionIn"];
            };
        };
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ReleasePage"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    dashboard_get_api_v1_admin_dashboard_get: {
        parameters: {
            query?: {
                days?: number;
                country?: string | null;
                pair?: string | null;
                platform?: string | null;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["DashboardOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    dashboard_metric_api_v1_admin_dashboard_metric__metric_id__get: {
        parameters: {
            query?: {
                from?: string | null;
                to?: string | null;
                gran?: ("day" | "week" | "month") | null;
                country?: string | null;
                pair?: string | null;
                platform?: string | null;
                source?: string | null;
                model?: string | null;
                channel?: string | null;
                entry?: string | null;
                dim?: string | null;
                val?: string | null;
                tab?: string | null;
            };
            header?: never;
            path: {
                metric_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["MetricDetailOut"];
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    dev_captcha_answer_api_v1_dev_captcha_answer_get: {
        parameters: {
            query: {
                captcha_id: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
    dev_outbox_api_v1_dev_outbox_get: {
        parameters: {
            query: {
                email: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Successful Response */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": unknown;
                };
            };
            /** @description 统一错误 */
            default: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ErrorBody"];
                };
            };
        };
    };
}
