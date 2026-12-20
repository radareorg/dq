; Which byte wraps to zero on increment?
(set-logic QF_BV)
(declare-const x (_ BitVec 8))
(assert (= (bvadd x (_ bv1 8)) (_ bv0 8)))
(check-sat)
