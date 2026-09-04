package com.example.sample

import android.app.Activity
import android.os.Bundle
import android.util.Log

data class Point(val x: Int, val y: Int)

class Counter(var count: Int = 0) {
    fun inc(): Int {
        count++
        return count
    }

    companion object {
        const val TAG = "Counter"
        @JvmStatic
        fun create(n: Int): Counter = Counter(n)
    }
}

fun String.shout(): String = this.uppercase() + "!"

fun describe(n: Int): String = when {
    n < 0 -> "negative"
    n == 0 -> "zero"
    n in 1..9 -> "small"
    else -> "big"
}

fun sum(xs: IntArray): Int {
    var total = 0
    for (x in xs) total += x
    return total
}

fun greet(name: String?): String {
    val safe = name ?: "world"
    return "Hello, $safe!"
}

fun maybeLength(s: String?): Int = s?.length ?: -1

fun countTo(n: Int): Int {
    var acc = 0
    for (i in 0 until n) {
        if (i % 2 == 0) continue
        acc += i
    }
    return acc
}

class MainActivity : Activity() {
    private var counter = Counter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val p = Point(1, 2)
        Log.d(Counter.TAG, "point=$p sum=${sum(intArrayOf(1, 2, 3))}")
        val names = listOf("a", "b")
        names.forEach { Log.d(Counter.TAG, it.shout()) }
        val doubled = names.map { it + it }
        Log.d(Counter.TAG, doubled.joinToString())
        if (counter.inc() > 3) {
            Log.w(Counter.TAG, "many")
        } else {
            Log.i(Counter.TAG, describe(counter.count))
        }
    }
}
