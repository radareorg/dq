// NativeAnalysis.ts owns the tuple layouts. Values are copied into the JS
// context, never exposing pointers to r2 objects across analysis edits.
static bool js_address(JSContextRef ctx, JSValueRef arg, ut64 *address) {
	if (!JSValueIsNumber (ctx, arg)) {
		return false;
	}
	double n = JSValueToNumber (ctx, arg, NULL);
	if (!(n >= 0 && n <= 9007199254740991.0) || (ut64)n != n) {
		return false;
	}
	*address = (ut64)n;
	return true;
}

// A named tfj miss emits a diagnostic. Check the same "func" keys as
// the full tfj listing before asking for a single prototype.
static JSValueRef js_has_prototype(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	if (argc != 1 || !JSValueIsString (ctx, argv[0])) {
		return JSValueMakeUndefined (ctx);
	}
	char *key = js_utf8 (ctx, argv[0], error);
	if (!key) {
		return JSValueMakeUndefined (ctx);
	}
	RCore *core = js_core (ctx);
	r_core_anal_type_init (core);
	const char *kind = sdb_const_get (core->anal->sdb_types, key, NULL);
	free (key);
	return JSValueMakeBoolean (ctx, kind && !strcmp (kind, "func"));
}

// Keep the same sorted key order as k anal/types/* and tej. Sorting all the
// function prototypes for either request dominates small decompilations.
static bool type_row(void *user, const char *key, const char *value) {
	return r_str_startswith (key, "struct.") || r_str_startswith (key, "typedef.") ||
		r_str_startswith (key, "fcnlink.");
}

static JSValueRef js_type_rows(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	RCore *core = js_core (ctx);
	r_core_anal_type_init (core);
	SdbList *rows = sdb_foreach_list_filter (core->anal->sdb_types, type_row, true);
	if (!rows) {
		return JSValueMakeUndefined (ctx);
	}
	RStrBuf buf = {0};
	SdbListIter *it;
	SdbKv *kv;
	bool ok = true;
	ls_foreach (rows, it, kv) {
		if (!r_strbuf_appendf (&buf, "%s=%s\n", sdbkv_key (kv), sdbkv_value (kv))) {
			ok = false;
			break;
		}
	}
	ls_free (rows);
	JSValueRef result = ok? js_string (ctx, r_strbuf_get (&buf)): JSValueMakeUndefined (ctx);
	r_strbuf_fini (&buf);
	return result;
}

static bool enum_row(void *user, const char *key, const char *value) {
	return !strcmp (value, "enum");
}

static void set_field(JSContextRef ctx, JSObjectRef object, const char *name, JSValueRef value, JSValueRef *error) {
	JSStringRef key = JSStringCreateWithUTF8CString (name);
	JSObjectSetProperty (ctx, object, key, value, kJSPropertyAttributeNone, error);
	JSStringRelease (key);
}

static JSValueRef js_enums(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	RCore *core = js_core (ctx);
	if (strcmp (r_config_get (core->config, "cfg.json.num"), "none")) {
		return JSValueMakeUndefined (ctx);
	}
	r_core_anal_type_init (core);
	Sdb *types = core->anal->sdb_types;
	SdbList *rows = sdb_foreach_list_filter (types, enum_row, true);
	if (!rows) {
		return JSValueMakeUndefined (ctx);
	}
	// Use dictionaries so even a member named "__proto__" is ordinary data.
	JSObjectRef enums = JSObjectMake (ctx, NULL, NULL);
	JSObjectSetPrototype (ctx, enums, JSValueMakeNull (ctx));
	SdbListIter *it;
	SdbKv *kv;
	ls_foreach (rows, it, kv) {
		const char *name = sdbkv_key (kv);
		JSObjectRef values = JSObjectMake (ctx, NULL, NULL);
		JSObjectSetPrototype (ctx, values, JSValueMakeNull (ctx));
		RList *members = r_type_get_enum (types, name);
		RListIter *iter;
		RTypeEnum *member;
		r_list_foreach (members, iter, member) {
			set_field (ctx, values, member->name, JSValueMakeNumber (ctx, r_num_math (NULL, member->val)), error);
		}
		r_list_free (members);
		set_field (ctx, enums, name, values, error);
	}
	ls_free (rows);
	return enums;
}

static JSValueRef js_functions(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	RCore *core = js_core (ctx);
	ut64 address;
	if (argc && !js_address (ctx, argv[0], &address)) {
		return JSValueMakeUndefined (ctx);
	}
	RList *functions = argc? r_anal_get_functions_in (core->anal, address): r_anal_get_fcns (core->anal);
	if (!functions) {
		return JSValueMakeUndefined (ctx);
	}
	JSObjectRef rows = JSObjectMakeArray (ctx, 0, NULL, error);
	RListIter *it;
	RAnalFunction *fcn;
	unsigned i = 0;
	r_list_foreach (functions, it, fcn) {
		char *name = r_core_anal_fcn_name (core, fcn);
		char *attrs = function_attrs (fcn);
		JSValueRef fields[] = {
			JSValueMakeNumber (ctx, fcn->addr), js_string (ctx, name),
			JSValueMakeNumber (ctx, r_anal_function_linear_size (fcn)),
			js_string (ctx, r_anal_function_cc (fcn)), js_string (ctx, attrs),
#if R2_ABIVERSION >= 212
			fcn->origin? js_string (ctx, r_anal_function_origin_name (fcn->origin)): JSValueMakeUndefined (ctx),
#endif
#if R2_ABIVERSION >= 213
			fcn->module? js_string (ctx, fcn->module): JSValueMakeUndefined (ctx),
			fcn->object? js_string (ctx, fcn->object): JSValueMakeUndefined (ctx),
#endif
		};
		free (name);
		free (attrs);
		JSObjectRef row = JSObjectMakeArray (ctx, R_ARRAY_SIZE (fields), fields, error);
		JSObjectSetPropertyAtIndex (ctx, rows, i++, row, error);
	}
	if (argc) {
		r_list_free (functions);
	}
	return rows;
}

// agfj supplies control flow, names and references. For the second decode,
// request operands without formatting the disassembly, masks and descriptions
// that aoj would produce. The client still checks the instruction bytes.
static JSValueRef js_operands(JSContextRef ctx, JSObjectRef fn, JSObjectRef self,
		size_t argc, const JSValueRef argv[], JSValueRef *error) {
	RCore *core = js_core (ctx);
	RAnal *anal = core->anal;
	ut64 address, count;
	ut8 bytes[64];
	if (argc != 2 || !js_address (ctx, argv[0], &address) ||
			!js_address (ctx, argv[1], &count) || count > 65536 ||
			core->rasm->pseudo || !anal->arch->session) {
		return JSValueMakeUndefined (ctx);
	}
	int width = r_arch_info (anal->arch, R_ARCH_INFO_MAXOP_SIZE);
	if (width <= 0 || width > sizeof (bytes)) {
		return JSValueMakeUndefined (ctx);
	}
	int mask = R_ARCH_OP_MASK_ESIL | R_ARCH_OP_MASK_OPEX | R_ARCH_OP_MASK_HINT | R_ARCH_OP_MASK_DISASM;
	if (anal->opt.stateful) {
		r_arch_session_reset (anal->arch->session);
		mask |= R_ARCH_OP_MASK_STATEFUL;
	}
	JSObjectRef rows = JSObjectMakeArray (ctx, 0, NULL, error);
	for (unsigned i = 0; i < count; i++) {
		RAnalOp op = {0};
		if (!r_io_read_at (core->io, address, bytes, width)) {
			return JSValueMakeUndefined (ctx);
		}
		int step = r_anal_op (anal, &op, address, bytes, width, mask);
		if (step < 1 || op.size != step || step > width || !op.mnemonic) {
			r_anal_op_fini (&op);
			return JSValueMakeUndefined (ctx);
		}
		const char *opex = R_STRBUF_SAFEGET (&op.opex);
		JSValueRef operands = JSValueMakeUndefined (ctx);
		if (R_STR_ISNOTEMPTY (opex)) {
			JSStringRef json = JSStringCreateWithUTF8CString (opex);
			operands = JSValueMakeFromJSONString (ctx, json);
			JSStringRelease (json);
			if (!operands) {
				r_anal_op_fini (&op);
				return JSValueMakeUndefined (ctx);
			}
		}
		char *mnemonic = op.mnemonic;
		char *space = strchr (mnemonic, ' ');
		if (space && op.prefix) {
			mnemonic = space + 1;
			space = strchr (mnemonic, ' ');
		}
		if (space) {
			*space = 0;
		}
		char hex[sizeof (bytes) * 2 + 1];
		r_hex_bin2str (bytes, step, hex);
		RAnalHint *hint = r_anal_hint_get (anal, address);
		const char *cond = (op.type & R_ANAL_OP_TYPE_COND)? r_anal_cond_type_tostring (op.cond): NULL;
		JSValueRef fields[] = {
			JSValueMakeNumber (ctx, address), JSValueMakeNumber (ctx, step),
			js_string (ctx, hex), js_string (ctx, mnemonic), js_string (ctx, r_anal_optype_tostring (op.type)),
			JSValueMakeNumber (ctx, op.delay), JSValueMakeNumber (ctx, op.ptrsize),
			js_string (ctx, cond), JSValueMakeNumber (ctx, hint? hint->immbase: 0),
			JSValueMakeNumber (ctx, hint? hint->nword: 0), operands
		};
		r_anal_hint_free (hint);
		r_anal_op_fini (&op);
		JSObjectRef row = JSObjectMakeArray (ctx, R_ARRAY_SIZE (fields), fields, error);
		JSObjectSetPropertyAtIndex (ctx, rows, i, row, error);
		address += step;
	}
	return rows;
}
