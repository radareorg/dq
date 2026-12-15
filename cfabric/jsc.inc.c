// Each plugin session owns one JS global. Its RCore is borrowed until fini.
#include <JavaScriptCore/JavaScript.h>

static JSValueRef js_string(JSContextRef ctx, const char *text) {
	JSStringRef str = JSStringCreateWithUTF8CString (text? text: "");
	JSValueRef value = JSValueMakeString (ctx, str);
	JSStringRelease (str);
	return value;
}

static char *js_utf8(JSContextRef ctx, JSValueRef value, JSValueRef *error) {
	JSStringRef str = JSValueToStringCopy (ctx, value, error);
	if (!str) {
		return NULL;
	}
	size_t size = JSStringGetMaximumUTF8CStringSize (str);
	char *text = malloc (size);
	if (text) {
		JSStringGetUTF8CString (str, text, size);
	}
	JSStringRelease (str);
	return text;
}

static RCore *js_core(JSContextRef ctx) {
	return JSObjectGetPrivate (JSContextGetGlobalObject (ctx));
}

#include "analysis.inc.c"

// Keep the translation between the engine's TypeScript API and this small
// host interface in src/cfabric-engine.ts.
static JSValueRef js_host(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	if (argc != 2 || !JSValueIsNumber (ctx, argv[0])) {
		return JSValueMakeUndefined (ctx);
	}
	double operation = JSValueToNumber (ctx, argv[0], NULL);
	if (!(operation >= 0 && operation <= 4)) {
		return JSValueMakeUndefined (ctx);
	}
	RCore *core = js_core (ctx);
	char *text = js_utf8 (ctx, argv[1], error);
	if (!text) {
		return JSValueMakeUndefined (ctx);
	}
	char *out = NULL;
	switch ((int)operation) {
	case 0:
		out = r_core_cmd_str (core, text);
		break;
	case 1:
		r_cons_printf (r_core_get_cons (core), "%s\n", text);
		break;
	case 2:
		R_LOG_ERROR ("%s", text);
		break;
	case 3:
		out = r_file_slurp (text, NULL);
		if (!out) {
			*error = js_string (ctx, "Could not read the requested file");
		}
		break;
	case 4:
		out = r_base64_encode_dyn ((const ut8 *)text, strlen (text));
		break;
	}
	free (text);
	JSValueRef result = js_string (ctx, out);
	free (out);
	return result;
}

static bool js_ok(JSContextRef ctx, JSValueRef error) {
	if (error) {
		char *message = js_utf8 (ctx, error, NULL);
		R_LOG_ERROR ("r2dq: %s", message? message: "JS exception");
		free (message);
		return false;
	}
	return true;
}

static JSGlobalContextRef load_engine(RCore *core) {
	static const JSStaticFunction methods[] = {
		{ "__r2dqHost", js_host, kJSPropertyAttributeReadOnly },
		{ "__r2dqFunctions", js_functions, kJSPropertyAttributeReadOnly },
		{ "__r2dqOperands", js_operands, kJSPropertyAttributeReadOnly },
		{ "__r2dqHasPrototype", js_has_prototype, kJSPropertyAttributeReadOnly },
		{ "__r2dqTypeRows", js_type_rows, kJSPropertyAttributeReadOnly },
		{ "__r2dqEnums", js_enums, kJSPropertyAttributeReadOnly },
		{ NULL, NULL, 0 }
	};
	JSClassDefinition def = kJSClassDefinitionEmpty;
	def.staticFunctions = methods;
	JSClassRef cls = JSClassCreate (&def);
	JSGlobalContextRef ctx = JSGlobalContextCreate (cls);
	JSClassRelease (cls);
	if (!JSObjectSetPrivate (JSContextGetGlobalObject (ctx), core)) {
		JSGlobalContextRelease (ctx);
		return NULL;
	}
	JSStringRef script = JSStringCreateWithUTF8CString (engine);
	JSValueRef error = NULL;
	JSEvaluateScript (ctx, script, NULL, NULL, 1, &error);
	JSStringRelease (script);
	if (!js_ok (ctx, error)) {
		JSGlobalContextRelease (ctx);
		return NULL;
	}
	return ctx;
}

static void free_engine(void *data) {
	JSGlobalContextRelease (data);
}

static bool run_engine(void *data, const char *arg) {
	JSGlobalContextRef ctx = data;
	JSObjectRef global = JSContextGetGlobalObject (ctx);
	JSStringRef key = JSStringCreateWithUTF8CString ("r2dqCommand");
	JSValueRef error = NULL;
	JSValueRef value = JSObjectGetProperty (ctx, global, key, &error);
	JSStringRelease (key);
	if (!js_ok (ctx, error) || !JSValueIsObject (ctx, value)) {
		return false;
	}
	JSObjectRef fn = JSValueToObject (ctx, value, NULL);
	JSValueRef input = js_string (ctx, arg);
	JSObjectCallAsFunction (ctx, fn, global, 1, &input, &error);
	return js_ok (ctx, error);
}
