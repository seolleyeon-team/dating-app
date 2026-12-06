import CoreBluetooth
import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate {
  private let screenSecurityChannelName = "com.seolleyeon.app/screen_security"
  private weak var privacyOverlayView: UIView?
  private var screenSecurityEnabled = false
  private var screenshotOverlayHideWorkItem: DispatchWorkItem?
  private var secureZones: [String: UITextField] = [:]

  // RES-14: personal values the app keeps locally must not travel in an
  // iCloud / Finder backup. NSUserDefaults cannot be excluded key by key, so
  // those values are stored as files in a directory under Application
  // Support that is marked "excluded from backup"
  // (lib/services/protected_local_store.dart is the only caller).
  private let protectedStorageChannelName = "com.seolleyeon.app/protected_storage"
  private let protectedStorageDirectoryName = "SeolleyeonProtected"
  // The Firestore offline cache lives under Application Support/firestore.
  private let firestoreCacheDirectoryName = "firestore"

  // FND-C3-3: flutter_ble_peripheral creates its CBPeripheralManager when the
  // plugin is REGISTERED, which is at launch. Creating a Bluetooth manager is
  // what makes iOS ask for the Bluetooth permission, so a new user could be
  // asked on the very first launch, long before any safety stamp. The
  // registration of that one plugin is therefore held back until the stamp
  // flow asks for it over this channel
  // (lib/features/chat/services/safety_stamp_ble_transport.dart).
  private let safetyStampBluetoothChannelName = "com.seolleyeon.app/safety_stamp_bluetooth"
  private static var deferredBlePeripheralRegistration: (() -> Void)?

  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    deferBlePeripheralPluginRegistration()
    GeneratedPluginRegistrant.register(with: self)
    excludeLocalDataFromBackup()
    if let registrar = registrar(forPlugin: "CaptureProtectedImagePlugin") {
      registrar.register(
        CaptureProtectedImageViewFactory(),
        withId: "com.seolleyeon.app/capture_protected_image"
      )
    }
    if let controller = window?.rootViewController as? FlutterViewController {
      let channel = FlutterMethodChannel(
        name: screenSecurityChannelName,
        binaryMessenger: controller.binaryMessenger
      )
      channel.setMethodCallHandler { [weak self] call, result in
        switch call.method {
        case "enableProtection":
          self?.enableScreenSecurityProtection()
          result(nil)
        case "enableSensitiveProtection":
          result(nil)
        case "disableSensitiveProtection":
          result(nil)
        case "registerSecureZone":
          self?.registerSecureZone(call.arguments)
          result(nil)
        case "unregisterSecureZone":
          self?.unregisterSecureZone(call.arguments)
          result(nil)
        default:
          result(FlutterMethodNotImplemented)
        }
      }
      let protectedStorageChannel = FlutterMethodChannel(
        name: protectedStorageChannelName,
        binaryMessenger: controller.binaryMessenger
      )
      protectedStorageChannel.setMethodCallHandler { [weak self] call, result in
        guard let self = self else {
          result(FlutterMethodNotImplemented)
          return
        }
        self.handleProtectedStorage(call, result: result)
      }
      let safetyStampBluetoothChannel = FlutterMethodChannel(
        name: safetyStampBluetoothChannelName,
        binaryMessenger: controller.binaryMessenger
      )
      safetyStampBluetoothChannel.setMethodCallHandler { call, result in
        switch call.method {
        case "authorization":
          // A class property: reading it creates no manager and asks nothing.
          // 0 notDetermined, 1 restricted, 2 denied, 3 allowedAlways.
          result(CBManager.authorization.rawValue)
        case "ensurePeripheralPlugin":
          AppDelegate.runDeferredBlePeripheralRegistration()
          result(true)
        default:
          result(FlutterMethodNotImplemented)
        }
      }
    } else {
      // Nobody could ask for the plugin later: register it now, as before.
      AppDelegate.runDeferredBlePeripheralRegistration()
    }
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  // MARK: - FND-C3-3 deferred Bluetooth peripheral plugin

  /// Makes `+[FlutterBlePeripheralPlugin registerWithRegistrar:]` remember the
  /// call instead of running it. If the class or the method is not found the
  /// plugin registers at launch exactly as before (nothing is lost, only the
  /// early permission prompt stays).
  private func deferBlePeripheralPluginRegistration() {
    let pluginClass: AnyClass? =
      NSClassFromString("flutter_ble_peripheral.FlutterBlePeripheralPlugin")
      ?? NSClassFromString("FlutterBlePeripheralPlugin")
    guard
      let pluginClass = pluginClass,
      let method = class_getClassMethod(
        pluginClass,
        NSSelectorFromString("registerWithRegistrar:")
      )
    else { return }
    typealias RegisterFunction = @convention(c) (AnyObject, Selector, AnyObject) -> Void
    let selector = method_getName(method)
    let original = unsafeBitCast(
      method_getImplementation(method),
      to: RegisterFunction.self
    )
    let deferred: @convention(block) (AnyObject, AnyObject) -> Void = { receiver, registrar in
      AppDelegate.deferredBlePeripheralRegistration = {
        original(receiver, selector, registrar)
      }
    }
    method_setImplementation(
      method,
      imp_implementationWithBlock(unsafeBitCast(deferred, to: AnyObject.self))
    )
  }

  /// Registers the held-back plugin once. No-op when nothing was deferred.
  private static func runDeferredBlePeripheralRegistration() {
    guard let register = deferredBlePeripheralRegistration else { return }
    deferredBlePeripheralRegistration = nil
    register()
  }

  // MARK: - RES-14 backup exclusion

  /// Marks `url` (a file or a directory with everything in it) as excluded
  /// from iCloud and Finder backups.
  private func excludeFromBackup(_ url: URL) -> Bool {
    var target = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    do {
      try target.setResourceValues(values)
      return true
    } catch {
      return false
    }
  }

  /// Creates `name` under Application Support if needed and excludes it from
  /// backups. Returns nil when either step fails: nothing is stored in a
  /// directory that could not be excluded.
  private func backupExcludedDirectory(named name: String) -> URL? {
    let fileManager = FileManager.default
    guard
      let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
    else {
      return nil
    }
    let directory = base.appendingPathComponent(name, isDirectory: true)
    do {
      try fileManager.createDirectory(
        at: directory,
        withIntermediateDirectories: true,
        attributes: nil
      )
    } catch {
      return nil
    }
    guard excludeFromBackup(directory) else { return nil }
    return directory
  }

  /// Runs at every launch: the flag belongs to the directory, and a
  /// directory that was deleted and created again does not keep it.
  private func excludeLocalDataFromBackup() {
    _ = backupExcludedDirectory(named: protectedStorageDirectoryName)
    // The Firestore SDK keeps its offline cache (documents the user has
    // read: chats, profiles) here. Excluded defensively, whatever the SDK
    // itself does.
    _ = backupExcludedDirectory(named: firestoreCacheDirectoryName)
  }

  /// One file per key; the key is hex-encoded so that it is a safe file name.
  private func protectedStorageFile(in directory: URL, key: String) -> URL {
    let name = key.utf8.map { String(format: "%02x", $0) }.joined()
    return directory.appendingPathComponent(name, isDirectory: false)
  }

  private func handleProtectedStorage(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    guard let directory = backupExcludedDirectory(named: protectedStorageDirectoryName) else {
      result(
        FlutterError(
          code: "unavailable",
          message: "The backup-excluded directory is not available.",
          details: nil
        )
      )
      return
    }
    let fileManager = FileManager.default

    if call.method == "deleteAll" {
      let files =
        (try? fileManager.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
      for file in files {
        try? fileManager.removeItem(at: file)
      }
      result(nil)
      return
    }

    guard
      let arguments = call.arguments as? [String: Any],
      let key = arguments["key"] as? String,
      !key.isEmpty
    else {
      result(FlutterError(code: "invalid-argument", message: "key is required", details: nil))
      return
    }
    let file = protectedStorageFile(in: directory, key: key)

    switch call.method {
    case "read":
      guard let data = try? Data(contentsOf: file) else {
        result(nil)
        return
      }
      result(String(data: data, encoding: .utf8))
    case "write":
      guard let value = arguments["value"] as? String else {
        result(FlutterError(code: "invalid-argument", message: "value is required", details: nil))
        return
      }
      do {
        try Data(value.utf8).write(
          to: file,
          options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
        result(nil)
      } catch {
        result(FlutterError(code: "write-failed", message: error.localizedDescription, details: nil))
      }
    case "delete":
      try? fileManager.removeItem(at: file)
      result(nil)
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  override func applicationWillResignActive(_ application: UIApplication) {
    super.applicationWillResignActive(application)
    if screenSecurityEnabled {
      showPrivacyOverlay()
    }
  }

  override func applicationDidBecomeActive(_ application: UIApplication) {
    super.applicationDidBecomeActive(application)
    guard screenSecurityEnabled else { return }
    // KakaoTalk / Universal Link resume can invoke this while
    // applicationState is still briefly `.inactive`. Checking state here
    // would keep the privacy cover forever ("blank/off screen").
    if UIScreen.main.isCaptured {
      showPrivacyOverlay()
    } else {
      hidePrivacyOverlay()
    }
  }

  private func enableScreenSecurityProtection() {
    guard !screenSecurityEnabled else {
      updatePrivacyOverlayVisibility()
      return
    }

    screenSecurityEnabled = true

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleScreenCaptureChanged),
      name: UIScreen.capturedDidChangeNotification,
      object: nil
    )

    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleUserDidTakeScreenshot),
      name: UIApplication.userDidTakeScreenshotNotification,
      object: nil
    )

    updatePrivacyOverlayVisibility()
  }

  @objc private func handleScreenCaptureChanged() {
    updatePrivacyOverlayVisibility()
  }

  @objc private func handleUserDidTakeScreenshot() {
    // iOS does not allow apps to block screenshots entirely.
    // Keep the splash overlay visible a bit longer to maximize the chance
    // that the captured frame contains the privacy cover instead of app content.
    showPrivacyOverlay()

    screenshotOverlayHideWorkItem?.cancel()
    let workItem = DispatchWorkItem { [weak self] in
      self?.updatePrivacyOverlayVisibility()
    }
    screenshotOverlayHideWorkItem = workItem
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: workItem)
  }

  private func updatePrivacyOverlayVisibility() {
    guard screenSecurityEnabled else { return }

    // Only force-show for screen capture. Do not treat brief `.inactive`
    // (KakaoTalk / Universal Link handoff) as a reason to cover the UI —
    // that left a stuck blank/"screen off" state on resume.
    // Background/resign cover is handled by applicationWillResignActive.
    if UIScreen.main.isCaptured {
      showPrivacyOverlay()
    } else if UIApplication.shared.applicationState == .active {
      hidePrivacyOverlay()
    }
  }

  private func showPrivacyOverlay() {
    guard let window = window else { return }

    if let overlay = privacyOverlayView {
      overlay.isHidden = false
      window.bringSubviewToFront(overlay)
      return
    }

    let overlay = UIView(frame: window.bounds)
    overlay.backgroundColor = UIColor(
      red: 250.0 / 255.0,
      green: 250.0 / 255.0,
      blue: 250.0 / 255.0,
      alpha: 1.0
    )
    overlay.isUserInteractionEnabled = false
    overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]

    let titleLabel = UILabel()
    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.attributedText = NSAttributedString(
      string: "설레연",
      attributes: [
        .underlineStyle: 0,
        .underlineColor: UIColor.clear
      ]
    )
    titleLabel.font = UIFont.systemFont(ofSize: 36, weight: .bold)
    titleLabel.textColor = UIColor(
      red: 1.0,
      green: 107.0 / 255.0,
      blue: 138.0 / 255.0,
      alpha: 1.0
    )

    let spinner = UIActivityIndicatorView(style: .medium)
    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.color = titleLabel.textColor
    spinner.startAnimating()

    overlay.addSubview(titleLabel)
    overlay.addSubview(spinner)

    NSLayoutConstraint.activate([
      titleLabel.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
      titleLabel.centerYAnchor.constraint(equalTo: overlay.centerYAnchor, constant: -10),
      spinner.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
      spinner.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 16)
    ])

    window.addSubview(overlay)
    window.bringSubviewToFront(overlay)
    privacyOverlayView = overlay
  }

  private func hidePrivacyOverlay() {
    screenshotOverlayHideWorkItem?.cancel()
    screenshotOverlayHideWorkItem = nil
    privacyOverlayView?.isHidden = true
  }

  private func registerSecureZone(_ args: Any?) {
    guard let window = window else { return }
    guard let payload = args as? [String: Any] else { return }
    guard let id = payload["id"] as? String, !id.isEmpty else { return }
    guard
      let x = payload["x"] as? CGFloat,
      let y = payload["y"] as? CGFloat,
      let width = payload["width"] as? CGFloat,
      let height = payload["height"] as? CGFloat
    else {
      return
    }

    let borderRadius = (payload["borderRadius"] as? CGFloat) ?? 0
    guard x.isFinite, y.isFinite, width.isFinite, height.isFinite else {
      return
    }
    guard width > 0, height > 0 else {
      return
    }
    let frame = CGRect(x: x, y: y, width: width, height: height)

    let field: UITextField
    if let existing = secureZones[id] {
      field = existing
    } else {
      let secureField = UITextField(frame: frame)
      secureField.isSecureTextEntry = true
      secureField.isUserInteractionEnabled = false
      secureField.isEnabled = false
      secureField.borderStyle = .none
      secureField.backgroundColor = .clear
      secureField.textColor = .clear
      secureField.tintColor = .clear
      secureField.alpha = 0.02
      secureField.clipsToBounds = true
      secureField.layer.masksToBounds = true
      secureField.inputView = UIView(frame: .zero)
      secureField.inputAccessoryView = UIView(frame: .zero)
      secureZones[id] = secureField
      window.addSubview(secureField)
      field = secureField
    }

    field.frame = frame
    field.layer.cornerRadius = borderRadius
    if let overlay = privacyOverlayView, !overlay.isHidden {
      window.bringSubviewToFront(field)
      window.bringSubviewToFront(overlay)
    } else {
      window.bringSubviewToFront(field)
    }
  }

  private func unregisterSecureZone(_ args: Any?) {
    guard let payload = args as? [String: Any] else { return }
    guard let id = payload["id"] as? String, !id.isEmpty else { return }
    guard let field = secureZones.removeValue(forKey: id) else { return }
    field.removeFromSuperview()
  }
}
