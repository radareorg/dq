#include <cfabric-ts.h>
#include <r_core.h>
#include <stdlib.h>
#include <string.h>

// r2frida-compile package for the parts of the engine still requiring QuickJS.
static const char engine[] = {
#include "engine.inc"
};

extern void r2dq_command(CfTsNativeHandle session, CfTsString *argument);

CfTsString *r2dq_cmd(CfTsNativeHandle handle, CfTsString *input) {
	RCorePluginSession *session = handle;
	char *cmd = cf_ts_string_to_utf8 (input, NULL);
	char *out = cmd? r_core_cmd_str (session->core, cmd): NULL;
	free (cmd);
	CfTsString *result = cf_ts_string_from_utf8 (out? out: "", out? strlen (out): 0);
	free (out);
	return result;
}

void r2dq_log(CfTsNativeHandle handle, CfTsString *text) {
	RCorePluginSession *session = handle;
	char *s = cf_ts_string_to_utf8 (text, NULL);
	if (s) {
		r_cons_printf (r_core_get_cons (session->core), "%s\n", s);
		free (s);
	}
}

static RLang *load_engine(RCore *core) {
	RLang *lang = r_lang_new ();
	if (!lang) {
		return NULL;
	}
	r_lang_set_user_ptr (lang, core);
	lang->cons = core->cons;
	lang->cmd_str = core->lang->cmd_str;
	lang->cmdf = core->lang->cmdf;
	lang->call_at = core->lang->call_at;
	if (!r_lang_use (lang, "qjs") || !r_lang_run_string (lang, engine)) {
		r_lang_free (lang);
		return NULL;
	}
	return lang;
}

bool r2dq_decompile(CfTsNativeHandle handle, CfTsString *argument) {
	RCorePluginSession *session = handle;
	if (!session->data) {
		session->data = load_engine (session->core);
		if (!session->data) {
			return false;
		}
	}
	char *arg = cf_ts_string_to_utf8 (argument, NULL);
	if (!arg) {
		return false;
	}
	char *escaped = r_str_escape_json (arg, strlen (arg));
	free (arg);
	char *code = escaped? r_str_newf ("r2dqCommand (\"%s\")", escaped): NULL;
	free (escaped);
	bool ok = code && r_lang_run_string (session->data, code);
	free (code);
	return ok;
}

static bool init(RCorePluginSession *session) {
	session->data = NULL;
	cf_ts_init ();
	return true;
}

static bool fini(RCorePluginSession *session) {
	r_lang_free (session->data);
	cf_ts_fini ();
	return true;
}

static RCmdResult command(RCmdContext *ctx) {
	RCorePluginSession *session = ctx->handler_user;
	// Preserve the full suffix, including spaces and quoted script paths.
	const char *suffix = ctx->subcmd.a;
	CfTsString *arg = cf_ts_string_from_utf8 (suffix, strlen (suffix));
	if (!arg) {
		return (RCmdResult) { .status = 1 };
	}
	r2dq_command (session, arg);
	cf_ts_string_release (arg);
	return (RCmdResult) { 0 };
}

static RCorePlugin plugin = {
	.meta = {
		.name = "r2dq_cfabric",
		.desc = "r2dq decompiler with CFabric command dispatch (pdq?)",
	},
	.init = init,
	.fini = fini,
	.command = "pdq",
	.call_ctx = command,
};

R_API RLibStruct radare_plugin = {
	.type = R_LIB_TYPE_CORE,
	.data = &plugin,
	.version = R2_VERSION,
	.abiversion = R2_ABIVERSION
};
