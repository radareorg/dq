package com.example.more

import android.util.Log

sealed class Shape {
    data class Circle(val r: Double) : Shape()
    data class Rect(val w: Double, val h: Double) : Shape()
    object Empty : Shape()
}

enum class Color { RED, GREEN, BLUE }

interface Greeter {
    fun greet(name: String): String
    fun hello(): String = greet("hello")
}

object Registry {
    val items = mutableListOf<String>()
    fun add(s: String) { items.add(s) }
}

class Widget(val id: Int) : Greeter {
    lateinit var label: String
    val cached: String by lazy { "w$id" }
    var clicks = 0
        private set

    override fun greet(name: String): String = "Widget $id says $name"

    fun click() { clicks++ }

    fun area(shape: Shape): Double = when (shape) {
        is Shape.Circle -> 3.14 * shape.r * shape.r
        is Shape.Rect -> shape.w * shape.h
        Shape.Empty -> 0.0
    }

    fun colorName(c: Color): String = when (c) {
        Color.RED -> "red"
        Color.GREEN -> "green"
        Color.BLUE -> "blue"
    }

    fun digit(n: Int): String = when (n) {
        0 -> "zero"
        1 -> "one"
        2, 3 -> "few"
        in 4..9 -> "many"
        else -> "other"
    }

    fun byName(s: String): Int = when (s) {
        "one" -> 1
        "two" -> 2
        else -> -1
    }

    fun safeDiv(a: Int, b: Int): Int {
        return try {
            a / b
        } catch (e: ArithmeticException) {
            Log.e("W", "div", e)
            0
        } finally {
            click()
        }
    }

    fun mustBePositive(n: Int): Int {
        if (n <= 0) throw IllegalArgumentException("n must be positive: $n")
        return n
    }

    fun sumTo(n: Int): Long {
        var acc = 0L
        var i = 1
        while (i <= n) { acc += i; i++ }
        return acc
    }

    fun evens(n: Int): List<Int> {
        val out = ArrayList<Int>()
        for (i in 0 until n step 2) out.add(i)
        return out
    }

    fun countdown(n: Int): String {
        val sb = StringBuilder()
        for (i in n downTo 1) sb.append(i).append(' ')
        return sb.toString().trim()
    }

    fun firstLong(xs: List<String>): String? = xs.firstOrNull { it.length > 3 }

    fun lengthOrZero(s: String?): Int = s?.length ?: 0

    fun upper(s: String?): String = s?.let { it.uppercase() } ?: "none"

    fun forceLen(s: String?): Int = s!!.length

    fun avg(vararg xs: Int): Double = if (xs.isEmpty()) 0.0 else xs.sum().toDouble() / xs.size

    fun swap(p: Pair<Int, Int>): Pair<Int, Int> {
        val (a, b) = p
        return Pair(b, a)
    }

    fun classOf(): Class<*> = Widget::class.java

    fun runLater(r: Runnable) { Thread(r).start() }

    fun schedule() {
        runLater { Log.d("W", "later $id") }
        runLater(Runnable { click() })
    }

    @Synchronized fun syncClick() { clicks += 2 }

    fun locked(lock: Any) {
        synchronized(lock) { clicks++ }
    }

    fun asString(o: Any?): String? = o as? String

    fun bigArray(): IntArray = intArrayOf(1, 2, 3, 4, 5, 6, 7, 8)

    fun doWhile(n: Int): Int {
        var i = n
        do { i-- } while (i > 0)
        return i
    }

    fun floats(a: Float, b: Float): Boolean = a > b

    fun longs(a: Long, b: Long): Boolean = a < b

    fun nullableToString(x: Int?): String = x?.toString() ?: "null"

    fun apply2(): Widget = apply { click() }

    fun labels(): String = if (::label.isInitialized) label else "unset"
}
