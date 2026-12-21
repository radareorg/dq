#include <cfabric-ts.h>
#include <r_core.h>
#include <stdlib.h>
#include <string.h>

#ifndef R2DQ_NATIVE
// r2frida-compile bundle for the parts of the engine still requiring JS.
static const char engine[] = {
#include "engine.inc"
};
#endif

extern void r2dq_command(CfTsNativeHandle session, CfTsString *argument);

static RAnalFunction *current_function(RCore *core) {
	RAnalFunction *fcn = r_anal_get_function_at (core->anal, core->addr);
	if (!fcn) {
		RList *matches = r_anal_get_functions_in (core->anal, core->addr);
		fcn = r_list_first (matches);
		r_list_free (matches);
	}
	return fcn;
}

static char *function_attrs(RAnalFunction *fcn) {
	// Match the derived flags refreshed by radare2's afij.
	r_anal_function_purity (fcn);
	r_anal_function_islineal (fcn);
	// Counting calls refreshes R_ANAL_FCN_ATTR_RECURSIVE after xref edits.
	r_anal_function_count_refs (fcn, R_ANAL_REF_TYPE_CALL);
	return r_anal_function_attrs_tostring (fcn->attrs, false);
}

static CfTsString *take_string(char *text) {
	CfTsString *result = cf_ts_string_from_utf8 (text? text: "", text? strlen (text): 0);
	free (text);
	return result;
}

CfTsString *r2dq_functionName(CfTsNativeHandle handle) {
	RCorePluginSession *session = handle;
	RAnalFunction *fcn = current_function (session->core);
	return take_string (fcn? r_core_anal_fcn_name (session->core, fcn): NULL);
}

CfTsString *r2dq_functionOrigin(CfTsNativeHandle handle) {
	const char *origin = "";
#if R2_ABIVERSION >= 212
	RCorePluginSession *session = handle;
	RAnalFunction *fcn = current_function (session->core);
	if (fcn && fcn->origin) {
		origin = r_anal_function_origin_name (fcn->origin);
	}
#endif
	return cf_ts_string_from_utf8 (origin, strlen (origin));
}

static CfTsString *function_owner(CfTsNativeHandle handle, bool module) {
	const char *value = NULL;
#if R2_ABIVERSION >= 213
	RCorePluginSession *session = handle;
	RAnalFunction *fcn = current_function (session->core);
	if (fcn) {
		value = module? fcn->module: fcn->object;
	}
#endif
	return cf_ts_string_from_utf8 (value? value: "", value? strlen (value): 0);
}

CfTsString *r2dq_functionModule(CfTsNativeHandle handle) {
	return function_owner (handle, true);
}

CfTsString *r2dq_functionObject(CfTsNativeHandle handle) {
	return function_owner (handle, false);
}

CfTsString *r2dq_functionAttrs(CfTsNativeHandle handle) {
	RCorePluginSession *session = handle;
	RAnalFunction *fcn = current_function (session->core);
	return take_string (fcn? function_attrs (fcn): NULL);
}

void r2dq_log(CfTsNativeHandle handle, CfTsString *text) {
	RCorePluginSession *session = handle;
	char *s = cf_ts_string_to_utf8 (text, NULL);
	if (s) {
		r_cons_printf (r_core_get_cons (session->core), "%s\n", s);
		free (s);
	}
}

#ifdef R2DQ_NATIVE
#include "block.inc.c"
#else
#ifdef R2DQ_JSC
#include "jsc.inc.c"
#else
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

static void free_engine(void *data) {
	r_lang_free (data);
}

static bool run_engine(void *data, const char *arg) {
	char *escaped = r_str_escape_json (arg, strlen (arg));
	char *code = escaped? r_str_newf ("r2dqCommand (\"%s\")", escaped): NULL;
	free (escaped);
	bool ok = code && r_lang_run_string (data, code);
	free (code);
	return ok;
}
#endif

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
	bool ok = run_engine (session->data, arg);
	free (arg);
	return ok;
}
#endif

static bool init(RCorePluginSession *session) {
	session->data = NULL;
	cf_ts_init ();
	return true;
}

static bool fini(RCorePluginSession *session) {
#ifndef R2DQ_NATIVE
	if (session->data) {
		free_engine (session->data);
	}
#endif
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
