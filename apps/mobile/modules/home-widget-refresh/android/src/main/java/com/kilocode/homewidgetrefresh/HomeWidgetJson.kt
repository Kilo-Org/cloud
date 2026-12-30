package com.kilocode.homewidgetrefresh

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import org.json.JSONArray
import org.json.JSONObject

/** Converts a stored JSON payload into the map React Native's bridge accepts. */
internal fun jsonValue(value: Any?): Any? = when (value) {
  JSONObject.NULL -> null
  is JSONObject -> jsonMap(value)
  is JSONArray -> (0 until value.length()).map { jsonValue(value.get(it)) }
  else -> value
}
internal fun jsonMap(value: JSONObject): Map<String, Any?> = value.keys().asSequence().associateWith { jsonValue(value.get(it)) }

/** Builds a bridge map directly from JSON in a single traversal. */
internal fun writableMap(value: JSONObject): WritableMap {
  val map = Arguments.createMap()
  writeJsonObject(value, map)
  return map
}

internal fun writableArray(value: JSONArray): WritableArray {
  val array = Arguments.createArray()
  writeJsonArray(value, array)
  return array
}

private fun writeJsonObject(value: JSONObject, target: WritableMap) {
  val keys = value.keys()
  while (keys.hasNext()) {
    val key = keys.next()
    when (val item = value.get(key)) {
      null, JSONObject.NULL -> target.putNull(key)
      is Boolean -> target.putBoolean(key, item)
      is Int -> target.putInt(key, item)
      is Number -> target.putDouble(key, item.toDouble())
      is String -> target.putString(key, item)
      is JSONObject -> target.putMap(key, writableMap(item))
      is JSONArray -> target.putArray(key, writableArray(item))
      else -> target.putString(key, item.toString())
    }
  }
}

private fun writeJsonArray(value: JSONArray, target: WritableArray) {
  for (index in 0 until value.length()) {
    when (val item = value.get(index)) {
      null, JSONObject.NULL -> target.pushNull()
      is Boolean -> target.pushBoolean(item)
      is Int -> target.pushInt(item)
      is Number -> target.pushDouble(item.toDouble())
      is String -> target.pushString(item)
      is JSONObject -> target.pushMap(writableMap(item))
      is JSONArray -> target.pushArray(writableArray(item))
      else -> target.pushString(item.toString())
    }
  }
}
