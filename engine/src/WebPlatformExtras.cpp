#include "config.h"
#include "WebPlatformExtras.h"

#include "CacheStorageWasm.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "FileSystemStorageWasm.h"
#include "Host.h"
#include "MediaStreamWasm.h"
#include "Storage.h"

#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/PropertyNameArray.h>
#include <JavaScriptCore/StrongInlines.h>
#include <WebCore/DOMWrapperWorld.h>
#include <WebCore/EventLoop.h>
#include <WebCore/Exception.h>
#include <WebCore/JSDOMExceptionHandling.h>
#include <WebCore/JSDOMGlobalObject.h>
#include <WebCore/JSDOMWrapperCache.h>
#include <WebCore/JSExecState.h>
#include <WebCore/ScriptExecutionContext.h>
#include <WebCore/SecurityOrigin.h>
#include <WebCore/ExceptionOr.h>
#include <WebCore/ScreenOrientationManager.h>
#include <WebCore/ScreenOrientationType.h>
#include <WebCore/StorageConnection.h>
#include <WebCore/StorageProvider.h>
#include <WebCore/UserScript.h>
#include <WebCore/WasmPlatform.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RefCounted.h>
#include <wtf/TZoneMallocInlines.h>
#include <wtf/WeakHashSet.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite {

using namespace WebCore;

// ---------------------------------------------------------------- navigator.storage

// Per origin like OriginQuotaManager in WebKit2: the quota is the IndexedDB
// limit (Storage.cpp), usage is what the origin has in IndexedDB, Cache API and
// OPFS. The uploads of the views in /data/tmp do not count.
static uint64_t storageUsage(const ClientOrigin& origin)
{
    return indexedDBUsage(origin) + cacheStorageUsage(origin) + fileSystemUsage(origin);
}

class StorageConnectionWasm final : public StorageConnection {
public:
    static Ref<StorageConnectionWasm> create() { return adoptRef(*new StorageConnectionWasm); }

    void getPersisted(ClientOrigin&&, PersistCallback&& completionHandler) final { completionHandler(false); }
    void persist(const ClientOrigin&, PersistCallback&& completionHandler) final { completionHandler(false); }
    void fileSystemGetDirectory(ClientOrigin&& origin, GetDirectoryCallback&& completionHandler) final
    {
        // Origin private file system (FileSystemStorageWasm.cpp)
        BrowserLite::fileSystemGetDirectory(origin, WTF::move(completionHandler));
    }
    void getEstimate(ClientOrigin&& origin, GetEstimateCallback&& completionHandler) final
    {
        completionHandler(ExceptionOr<StorageEstimate> { StorageEstimate { storageUsage(origin), indexedDBQuota() } });
    }
};

class StorageProviderWasm final : public StorageProvider {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(StorageProviderWasm);
public:
    StorageConnection& storageConnection() final { return m_connection.get(); }
    String ensureMediaKeysStorageDirectoryForOrigin(const SecurityOriginData&) final { return { }; }
    void setMediaKeysStorageDirectory(const String&) final { }

private:
    Ref<StorageConnectionWasm> m_connection { StorageConnectionWasm::create() };
};

UniqueRef<StorageProvider> createStorageProvider()
{
    return makeUniqueRef<StorageProviderWasm>();
}

// ---------------------------------------------------------------- screen.orientation

// Like Chrome on the desktop: orientation from the screen size, locking does
// not work (lock() rejects with NotSupportedError).
class ScreenOrientationManagerWasm final : public ScreenOrientationManager, public RefCounted<ScreenOrientationManagerWasm> {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(ScreenOrientationManagerWasm);
public:
    void ref() const final { RefCounted::ref(); }
    void deref() const final { RefCounted::deref(); }

    ScreenOrientationType currentOrientation() final
    {
        auto rect = WasmPlatform::screenInfo().rect;
        return rect.width() >= rect.height() ? ScreenOrientationType::LandscapePrimary : ScreenOrientationType::PortraitPrimary;
    }

    void lock(ScreenOrientationLockType, CompletionHandler<void(std::optional<Exception>&&)>&& completionHandler) final
    {
        completionHandler(Exception { ExceptionCode::NotSupportedError, "screen.orientation.lock() is not available on this device."_s });
    }

    void unlock() final { }
    void addObserver(ScreenOrientationManagerObserver& observer) final { m_observers.add(observer); }
    void removeObserver(ScreenOrientationManagerObserver& observer) final { m_observers.remove(observer); }

    void notifyIfChanged()
    {
        auto orientation = currentOrientation();
        if (orientation == m_lastOrientation)
            return;
        m_lastOrientation = orientation;
        Vector<Ref<ScreenOrientationManagerObserver>> observers;
        for (auto& observer : m_observers)
            observers.append(observer);
        for (auto& observer : observers)
            observer->screenOrientationDidChange(orientation);
    }

private:
    WeakHashSet<ScreenOrientationManagerObserver> m_observers;
    ScreenOrientationType m_lastOrientation { ScreenOrientationType::LandscapePrimary };
};

static ScreenOrientationManagerWasm& orientationManager()
{
    static NeverDestroyed<Ref<ScreenOrientationManagerWasm>> manager = adoptRef(*new ScreenOrientationManagerWasm);
    return manager.get();
}

ScreenOrientationManager& screenOrientationManager()
{
    return orientationManager();
}

void screenOrientationMayHaveChanged()
{
    orientationManager().notifyIfChanged();
}

// ---------------------------------------------------------------- Polyfills

// Runs in every window before any script of the page (main world), called by
// installPageExtensions. Only APIs that WebKit browsers have and that can be
// rebuilt cleanly with existing means: pages see a WebKit browser (#667).
static constexpr auto polyfillSource = R"JS(() => {
  const defineValue = (target, name, value) => Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
  // Built on the first access only (getter on globalThis): the classes cost
  // time in every frame otherwise, even if the page never needs them. Nothing
  // defined leaves no getter behind.
  const lazy = (names, build) => {
    if (names.some((name) => name in globalThis))
      return;
    let built = false;
    const getters = new Map();
    const run = () => {
      if (built)
        return;
      built = true;
      try {
        build();
      } catch (e) {
        reportError(e);
      }
      for (const [name, getter] of getters) {
        if (Object.getOwnPropertyDescriptor(globalThis, name)?.get === getter)
          delete globalThis[name];
      }
    };
    for (const name of names) {
      const get = () => {
        run();
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        return descriptor && 'value' in descriptor ? descriptor.value : undefined;
      };
      getters.set(name, get);
      Object.defineProperty(globalThis, name, { get, set(value) { defineValue(globalThis, name, value); }, configurable: true, enumerable: false });
    }
  };

  // WebAuthn without an authenticator (#298): pages that expect PublicKeyCredential (Safari has
  // it) find no passkeys and fall back to passwords; create() and get() fail like a dialog the
  // user closed
  if (isSecureContext && typeof Navigator === 'function' && !('credentials' in Navigator.prototype)) {
    lazy(['Credential', 'PublicKeyCredential', 'CredentialsContainer'], () => {
      const illegal = () => {
        throw new TypeError('Illegal constructor');
      };
      const bytes = (text) => {
        const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
        return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')), (c) => c.charCodeAt(0)).buffer;
      };
      const withIds = (list) => list.map((entry) => ({ ...entry, id: bytes(entry.id) }));
      class Credential {
        constructor() { illegal(); }
      }
      class PublicKeyCredential extends Credential {
        static isUserVerifyingPlatformAuthenticatorAvailable() { return Promise.resolve(false); }
        static isConditionalMediationAvailable() { return Promise.resolve(false); }
        static getClientCapabilities() {
          return Promise.resolve({
            conditionalCreate: false, conditionalGet: false, hybridTransport: false, passkeyPlatformAuthenticator: false,
            userVerifyingPlatformAuthenticator: false, relatedOrigins: false, signalAllAcceptedCredentials: false,
            signalCurrentUserDetails: false, signalUnknownCredential: false,
          });
        }
        static parseCreationOptionsFromJSON(options) {
          const parsed = { ...options, challenge: bytes(options.challenge), user: { ...options.user, id: bytes(options.user.id) } };
          if (options.excludeCredentials)
            parsed.excludeCredentials = withIds(options.excludeCredentials);
          return parsed;
        }
        static parseRequestOptionsFromJSON(options) {
          const parsed = { ...options, challenge: bytes(options.challenge) };
          if (options.allowCredentials)
            parsed.allowCredentials = withIds(options.allowCredentials);
          return parsed;
        }
        static signalUnknownCredential() { return Promise.resolve(); }
        static signalAllAcceptedCredentials() { return Promise.resolve(); }
        static signalCurrentUserDetails() { return Promise.resolve(); }
      }
      const refuse = (options) => {
        if (options?.signal?.aborted)
          return Promise.reject(options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
        if (!options?.publicKey)
          return Promise.reject(new DOMException('Only public key credentials are supported.', 'NotSupportedError'));
        return Promise.reject(new DOMException('No authenticator is available.', 'NotAllowedError'));
      };
      class CredentialsContainer {
        constructor() { illegal(); }
        get(options) { return refuse(options); }
        create(options) { return refuse(options); }
        store() { return Promise.reject(new DOMException('Storing credentials is not supported.', 'NotSupportedError')); }
        preventSilentAccess() { return Promise.resolve(); }
      }
      defineValue(globalThis, 'Credential', Credential);
      defineValue(globalThis, 'PublicKeyCredential', PublicKeyCredential);
      defineValue(globalThis, 'CredentialsContainer', CredentialsContainer);
    });
    // The same object on every access; the classes come with it
    let container;
    Object.defineProperty(Navigator.prototype, 'credentials', {
      get() {
        return container ??= Object.create(globalThis.CredentialsContainer.prototype);
      },
      configurable: true,
      enumerable: true,
    });
  }
})JS";

// ---------------------------------------------------------------- Host bridge

namespace {

struct PendingHostCall {
    JSC::Strong<JSC::JSGlobalObject> globalObject;
    JSC::Strong<JSC::JSObject> callback;
};

HashMap<uint64_t, PendingHostCall>& pendingHostCalls()
{
    static NeverDestroyed<HashMap<uint64_t, PendingHostCall>> calls;
    return calls;
}

// Only these host APIs can be reached by a page through the polyfills, each
// only with its feature
bool isAllowedHostCall(const String& name)
{
    static constexpr std::pair<ASCIILiteral, Feature> allowed[] = {
        { "rtc-create"_s, Feature::WebRTC }, { "rtc-op"_s, Feature::WebRTC }, { "rtc-poll"_s, Feature::WebRTC }, { "rtc-send"_s, Feature::WebRTC },
        { "rtc-channel"_s, Feature::WebRTC }, { "rtc-channel-close"_s, Feature::WebRTC }, { "rtc-close"_s, Feature::WebRTC },
        { "rtc-close-all"_s, Feature::WebRTC }, { "rtc-receive"_s, Feature::WebRTC }, { "rtc-track"_s, Feature::WebRTC },
        { "pip-enter"_s, Feature::PictureInPicture }, { "pip-exit"_s, Feature::PictureInPicture }, { "pip-wait"_s, Feature::PictureInPicture },
    };
    for (auto& [entry, feature] : allowed) {
        if (name == entry)
            return featureEnabled(feature);
    }
    return false;
}

}

uint64_t addHostCall(JSC::JSGlobalObject& globalObject, JSC::JSObject& callback)
{
    static uint64_t nextIdentifier;
    auto identifier = ++nextIdentifier;
    auto& vm = globalObject.vm();
    pendingHostCalls().add(identifier, PendingHostCall { { vm, &globalObject }, { vm, &callback } });
    return identifier;
}

// ---------------------------------------------------------------- Prototypes on demand

// Entries of the polyfills for DOM prototypes the window has not created yet
// (class name -> properties). Stored under a private name on the global object,
// the page does not see it.
static const JSC::Identifier& pendingPrototypeExtensionsName()
{
    static NeverDestroyed<JSC::Identifier> name = JSC::Identifier::fromUid(JSC::PrivateName(JSC::PrivateName::PrivateSymbol, "blPendingPrototypeExtensions"_s));
    return name;
}

// Like Object.defineProperties it reads the descriptors (page code may run
// meanwhile) and stores them as objects without prototype only the engine
// knows: name -> descriptor, fields like in Object.defineProperty
static JSC::JSObject* readDescriptors(JSC::JSGlobalObject& globalObject, JSC::JSObject& descriptors)
{
    auto& vm = globalObject.vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& names = vm.propertyNames;
    JSC::PropertyNameArrayBuilder propertyNames(vm, JSC::PropertyNameMode::StringsAndSymbols, JSC::PrivateSymbolMode::Exclude);
    descriptors.methodTable()->getOwnPropertyNames(&descriptors, &globalObject, propertyNames, JSC::DontEnumPropertiesMode::Exclude);
    RETURN_IF_EXCEPTION(scope, nullptr);
    auto* entries = JSC::constructEmptyObject(vm, globalObject.nullPrototypeObjectStructure());
    for (auto& name : propertyNames) {
        // Polyfills need no numbers as names
        if (JSC::parseIndex(name))
            continue;
        auto value = descriptors.get(&globalObject, name);
        RETURN_IF_EXCEPTION(scope, nullptr);
        JSC::PropertyDescriptor descriptor;
        bool valid = JSC::toPropertyDescriptor(&globalObject, value, descriptor);
        RETURN_IF_EXCEPTION(scope, nullptr);
        if (!valid)
            return nullptr;
        auto* entry = JSC::constructEmptyObject(vm, globalObject.nullPrototypeObjectStructure());
        if (descriptor.value())
            entry->putDirect(vm, names->value, descriptor.value());
        if (descriptor.getterPresent())
            entry->putDirect(vm, names->get, descriptor.getter());
        if (descriptor.setterPresent())
            entry->putDirect(vm, names->set, descriptor.setter());
        if (descriptor.writablePresent())
            entry->putDirect(vm, names->writable, JSC::jsBoolean(descriptor.writable()));
        if (descriptor.enumerablePresent())
            entry->putDirect(vm, names->enumerable, JSC::jsBoolean(descriptor.enumerable()));
        if (descriptor.configurablePresent())
            entry->putDirect(vm, names->configurable, JSC::jsBoolean(descriptor.configurable()));
        entries->putDirect(vm, name, entry);
    }
    return entries;
}

// Puts the entries of readDescriptors on the prototype. No page code runs here:
// the engine created the objects, they are only read directly.
static void defineProperties(JSC::JSGlobalObject& globalObject, JSC::JSObject& target, JSC::JSObject& entries)
{
    auto& vm = globalObject.vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& names = vm.propertyNames;
    JSC::PropertyNameArrayBuilder propertyNames(vm, JSC::PropertyNameMode::StringsAndSymbols, JSC::PrivateSymbolMode::Exclude);
    entries.getOwnNonIndexPropertyNames(&globalObject, propertyNames, JSC::DontEnumPropertiesMode::Exclude);
    RETURN_IF_EXCEPTION(scope, void());
    for (auto& name : propertyNames) {
        auto* entry = asObject(entries.getDirect(vm, name));
        JSC::PropertyDescriptor descriptor;
        if (auto value = entry->getDirect(vm, names->value))
            descriptor.setValue(value);
        if (auto getter = entry->getDirect(vm, names->get))
            descriptor.setGetter(getter);
        if (auto setter = entry->getDirect(vm, names->set))
            descriptor.setSetter(setter);
        if (auto writable = entry->getDirect(vm, names->writable))
            descriptor.setWritable(writable.isTrue());
        if (auto enumerable = entry->getDirect(vm, names->enumerable))
            descriptor.setEnumerable(enumerable.isTrue());
        if (auto configurable = entry->getDirect(vm, names->configurable))
            descriptor.setConfigurable(configurable.isTrue());
        target.methodTable()->defineOwnProperty(&target, &globalObject, name, descriptor, false);
        RETURN_IF_EXCEPTION(scope, void());
    }
}

// WebCore creates the structure of a DOM class (domStructureCreatedHook, patch
// 0037). Page code never runs here, not even an error event.
static void domStructureCreated(JSDOMGlobalObject& globalObject, JSC::Structure& structure, const JSC::ClassInfo* classInfo)
{
    // Entries only exist in windows (main thread)
    if (!isMainThread())
        return;
    auto& vm = globalObject.vm();
    auto pending = globalObject.getDirect(vm, pendingPrototypeExtensionsName());
    if (!pending)
        return;
    auto entries = asObject(pending)->getDirect(vm, JSC::Identifier::fromString(vm, classInfo->className));
    if (!entries)
        return;
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    // An exception from before belongs to the caller
    if (scope.exception())
        return;
    defineProperties(globalObject, *structure.storedPrototypeObject(), *asObject(entries));
    if (auto* exception = scope.exception(); exception && !vm.isTerminationException(exception)) {
        log("Polyfill: prototype %s not extended", classInfo->className.characters());
        scope.clearException();
    }
}

// extendPrototype(className, descriptors) for the polyfills: the properties go
// on the prototype of the DOM class as soon as the window creates it (or right
// away if it exists). New classes and prototypes cost time in every frame, even
// if the page never needs them.
static JSC::JSObject* createPrototypeExtender(JSC::JSGlobalObject& globalObject)
{
    static bool hookInstalled;
    if (!std::exchange(hookInstalled, true))
        domStructureCreatedHook = domStructureCreated;
    auto& vm = globalObject.vm();
    return JSC::JSNativeStdFunction::create(vm, &globalObject, 2, "extendPrototype"_s, [](JSC::JSGlobalObject* lexicalGlobalObject, JSC::CallFrame* callFrame) -> JSC::EncodedJSValue {
        auto* globalObject = dynamicDowncast<JSDOMGlobalObject>(lexicalGlobalObject);
        auto& vm = lexicalGlobalObject->vm();
        auto scope = DECLARE_THROW_SCOPE(vm);
        auto className = callFrame->argument(0).toWTFString(lexicalGlobalObject);
        RETURN_IF_EXCEPTION(scope, { });
        auto* descriptors = callFrame->argument(1).getObject();
        if (!globalObject || !descriptors)
            return JSC::JSValue::encode(JSC::jsUndefined());
        auto classIdentifier = JSC::Identifier::fromString(vm, className);
        if (JSC::parseIndex(classIdentifier))
            return JSC::JSValue::encode(JSC::jsUndefined());
        auto* entries = readDescriptors(*globalObject, *descriptors);
        RETURN_IF_EXCEPTION(scope, { });
        if (!entries)
            return JSC::JSValue::encode(JSC::jsUndefined());
        JSC::JSObject* prototype = nullptr;
        for (auto& entry : std::as_const(*globalObject).structures()) {
            if (className == entry.key->className) {
                prototype = entry.value->storedPrototypeObject();
                break;
            }
        }
        if (prototype) {
            scope.release();
            defineProperties(*globalObject, *prototype, *entries);
            return JSC::JSValue::encode(JSC::jsUndefined());
        }
        auto pending = globalObject->getDirect(vm, pendingPrototypeExtensionsName());
        if (!pending) {
            pending = JSC::constructEmptyObject(vm, globalObject->nullPrototypeObjectStructure());
            globalObject->putDirect(vm, pendingPrototypeExtensionsName(), pending, static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
        }
        asObject(pending)->putDirect(vm, classIdentifier, entries);
        return JSC::JSValue::encode(JSC::jsUndefined());
    });
}

// host(name, payload, callback) for the polyfills: the host runs the call and
// answers with bl_host_call_result (hostCallFinished)
static JSC::JSObject* createHostCaller(JSC::JSGlobalObject& globalObject, int viewId)
{
    auto& vm = globalObject.vm();
    return JSC::JSNativeStdFunction::create(vm, &globalObject, 3, "host"_s, [viewId](JSC::JSGlobalObject* globalObject, JSC::CallFrame* callFrame) -> JSC::EncodedJSValue {
        auto& vm = globalObject->vm();
        auto scope = DECLARE_THROW_SCOPE(vm);
        auto name = callFrame->argument(0).toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, { });
        auto payload = callFrame->argument(1).toWTFString(globalObject);
        RETURN_IF_EXCEPTION(scope, { });
        auto* callback = callFrame->argument(2).getObject();
        if (!callback || !callback->isCallable())
            return JSC::JSValue::encode(JSC::jsUndefined());
        auto identifier = addHostCall(*globalObject, *callback);
        // Rejected like the host rejects (asynchronously), so the page's promise settles
        if (!isAllowedHostCall(name)) {
            hostCallFinished(identifier, false, "{\"name\":\"NotSupportedError\",\"message\":\"Not supported\"}"_s);
            return JSC::JSValue::encode(JSC::jsUndefined());
        }
        // The origin of the page: the host hands out handles (files) only to it again
        String origin;
        if (auto* domGlobalObject = dynamicDowncast<WebCore::JSDOMGlobalObject>(globalObject)) {
            if (RefPtr context = domGlobalObject->scriptExecutionContext())
                origin = context->securityOrigin() ? context->securityOrigin()->toString() : String { };
        }
        notifyHost(viewId, "host-call", makeString("{\"id\":"_s, identifier, ",\"name\":\""_s, jsonEscape(name), "\",\"origin\":\""_s, jsonEscape(origin), "\",\"payload\":\""_s, jsonEscape(payload), "\"}"_s));
        return JSC::JSValue::encode(JSC::jsUndefined());
    });
}

// The source URL "browser-lite" makes the functions print as [native code] (patch 0169), like
// the browser's own implementations of web APIs in Safari and Chrome; WasmBridge.cpp uses it too
static JSC::SourceCode engineFunctionSource(const String& source)
{
    return JSC::makeSource(source, { }, JSC::SourceTaintedOrigin::Untainted, "browser-lite"_s);
}

void callEngineFunction(JSC::JSGlobalObject& globalObject, const String& source, const JSC::ArgList& arguments)
{
    JSC::JSLockHolder lock(globalObject.vm());
    NakedPtr<JSC::Exception> exception;
    auto function = JSC::evaluate(&globalObject, engineFunctionSource(source), JSC::JSValue(), exception);
    if (!exception) {
        auto callData = JSC::getCallData(function);
        if (callData.type != JSC::CallData::Type::None)
            JSC::call(&globalObject, function, callData, JSC::jsUndefined(), arguments, exception);
    }
    if (exception)
        reportException(&globalObject, exception);
}

// Marks a window whose extensions are installed: the window object can be
// announced as cleared more than once
static const JSC::Identifier& extensionsInstalledName()
{
    static NeverDestroyed<JSC::Identifier> name = JSC::Identifier::fromUid(JSC::PrivateName(JSC::PrivateName::PrivateSymbol, "blExtensionsInstalled"_s));
    return name;
}

// The bridge of the window's polyfills, which the engine keeps for what they leave on it
static const JSC::Identifier& pageBridgeName()
{
    static NeverDestroyed<JSC::Identifier> name = JSC::Identifier::fromUid(JSC::PrivateName(JSC::PrivateName::PrivateSymbol, "blPageBridge"_s));
    return name;
}

JSC::JSObject* pageBridge(JSC::JSGlobalObject& globalObject)
{
    auto bridge = globalObject.getDirect(globalObject.vm(), pageBridgeName());
    return bridge ? bridge.getObject() : nullptr;
}

void installPageExtensions(JSC::JSGlobalObject& globalObject, int viewId)
{
    auto& vm = globalObject.vm();
    JSC::JSLockHolder lock(vm);
    if (globalObject.getDirect(vm, extensionsInstalledName()))
        return;
    globalObject.putDirect(vm, extensionsInstalledName(), JSC::jsBoolean(true), static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));

    auto* features = JSC::constructEmptyArray(&globalObject, nullptr);
    if (!features)
        return;
    for (auto& name : enabledFeatureNames())
        features->push(&globalObject, JSC::jsString(vm, name));
    auto* bridge = JSC::constructEmptyObject(vm, globalObject.nullPrototypeObjectStructure());
    bridge->putDirect(vm, JSC::Identifier::fromString(vm, "host"_s), createHostCaller(globalObject, viewId));
    bridge->putDirect(vm, JSC::Identifier::fromString(vm, "extendPrototype"_s), createPrototypeExtender(globalObject));
    bridge->putDirect(vm, JSC::Identifier::fromString(vm, "features"_s), features);
    if (featureEnabled(Feature::WebRTC) || featureEnabled(Feature::PictureInPicture))
        bridge->putDirect(vm, JSC::Identifier::fromString(vm, "media"_s), MediaStreams::createBridge(globalObject));
    globalObject.putDirect(vm, pageBridgeName(), bridge, static_cast<unsigned>(JSC::PropertyAttribute::DontEnum));
    JSC::MarkedArgumentBuffer arguments;
    arguments.append(bridge);
    if (featureEnabled(Feature::WebRTC) || featureEnabled(Feature::PictureInPicture))
        callEngineFunction(globalObject, String::fromUTF8(webrtcPolyfillSource), arguments);
    callEngineFunction(globalObject, String::fromUTF8(polyfillSource), { });
}

// The answer arrives as a task in the event loop of the document: if it is gone,
// the answer expires, in the back/forward cache it waits until the page is back.
// Called like WebCore's callbacks: the microtasks (the page's promise) run
// afterwards, errors go to the page's console.
void hostCallFinished(uint64_t identifier, bool ok, const String& resultJSON)
{
    auto call = pendingHostCalls().take(identifier);
    auto* globalObject = dynamicDowncast<JSDOMGlobalObject>(call.globalObject.get());
    RefPtr context = globalObject ? globalObject->scriptExecutionContext() : nullptr;
    if (!context || !call.callback)
        return;
    context->eventLoop().queueTask(TaskSource::Networking, [call = WTF::move(call), ok, resultJSON] {
        auto* globalObject = call.globalObject.get();
        auto& vm = globalObject->vm();
        JSC::JSLockHolder lock(vm);
        auto callData = JSC::getCallData(call.callback.get());
        JSC::MarkedArgumentBuffer arguments;
        arguments.append(JSC::jsBoolean(ok));
        arguments.append(JSC::jsString(vm, resultJSON));
        NakedPtr<JSC::Exception> exception;
        JSExecState::profiledCall(globalObject, JSC::ProfilingReason::Other, call.callback.get(), callData, JSC::jsUndefined(), arguments, exception);
        if (exception)
            reportException(globalObject, exception);
    });
}

} // namespace BrowserLite