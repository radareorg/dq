// Borrow analysis records for one call only. The TS side receives owned strings.
static RAnalBlock *single_block(RAnalFunction *fcn) {
	if (!fcn || RVecAnalBlockPtr_length (&fcn->bbs) != 1) {
		return NULL;
	}
	RAnalBlock *bb = *RVecAnalBlockPtr_at (&fcn->bbs, 0);
	return bb->addr == fcn->addr && bb->jump == UT64_MAX && bb->fail == UT64_MAX? bb: NULL;
}

CfTsString *r2dq_callingConvention(CfTsNativeHandle handle) {
	RCorePluginSession *session = handle;
	RAnalFunction *fcn = current_function (session->core);
	const char *cc = fcn && fcn->bits == 64? r_anal_function_cc (fcn): NULL;
	return cf_ts_string_from_utf8 (cc? cc: "", cc? strlen (cc): 0);
}

double r2dq_instructionCount(CfTsNativeHandle handle) {
	RCorePluginSession *session = handle;
	RAnalBlock *bb = single_block (current_function (session->core));
	return bb? bb->ninstr: 0;
}

CfTsString *r2dq_instruction(CfTsNativeHandle handle, double index) {
	RCorePluginSession *session = handle;
	RCore *core = session->core;
	RAnalBlock *bb = single_block (current_function (core));
	if (!bb || !(index >= 0 && index < bb->ninstr) || index != (int)index) {
		return cf_ts_string_from_utf8 ("", 0);
	}
	ut64 addr = r_anal_bb_opaddr_i (bb, (int)index);
	bool last = (int)index == bb->ninstr - 1;
	ut64 end = last? bb->addr + bb->size: r_anal_bb_opaddr_i (bb, (int)index + 1);
	RAnalOp *op = addr != UT64_MAX? r_core_anal_op (core, addr, R_ARCH_OP_MASK_ESIL): NULL;
	const char *text = NULL;
	if (op && op->size > 0 && end > addr && end - addr == op->size) {
		if (last) {
			if (op->type == R_ANAL_OP_TYPE_RET) {
				text = "ret";
			}
		} else {
			switch (op->type) {
			case R_ANAL_OP_TYPE_MOV:
			case R_ANAL_OP_TYPE_ADD:
			case R_ANAL_OP_TYPE_SUB:
			case R_ANAL_OP_TYPE_MUL:
			case R_ANAL_OP_TYPE_SHL:
			case R_ANAL_OP_TYPE_SHR:
			case R_ANAL_OP_TYPE_XOR:
			case R_ANAL_OP_TYPE_AND:
			case R_ANAL_OP_TYPE_OR:
				text = r_strbuf_get (&op->esil);
				break;
			}
		}
	}
	CfTsString *result = cf_ts_string_from_utf8 (text? text: "", text? strlen (text): 0);
	r_anal_op_free (op);
	return result;
}
