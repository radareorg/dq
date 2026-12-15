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
			js_string (ctx, r_anal_function_cc (fcn)), js_string (ctx, attrs)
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
