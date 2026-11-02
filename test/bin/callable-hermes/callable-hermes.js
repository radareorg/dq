// Compiled by official facebook/hermes v0.13.0 release tools (HBC 96).
function invokePlain(transform, value) {
  "use strict";
  return transform(value);
}
function invokeMethod(object, value) {
  return object.transform(value);
}
function invokeBound(transform, receiver, value) {
  return transform.call(receiver, value);
}
function invokeConstructor(transform, value) {
  return new transform(value);
}
function capturedCallback(capture) {
  return function transform(value) {
    return capture + value;
  };
}
