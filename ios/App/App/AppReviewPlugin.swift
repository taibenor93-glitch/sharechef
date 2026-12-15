import Capacitor
import StoreKit
import UIKit

// In-app rating prompt (see src/lib/appReview.ts), and installChannel():
// whether this build came from TestFlight or the App Store (see
// src/lib/installChannel.ts).
// Apple decides whether the prompt actually appears: at most 3 times a year
// per person, and never in TestFlight builds.
@objc(AppReviewPlugin)
public class AppReviewPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppReviewPlugin"
    public let jsName = "AppReview"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installChannel", returnType: CAPPluginReturnPromise)
    ]

    // TestFlight (and Xcode) builds carry a sandbox receipt; App Store builds don't.
    @objc func installChannel(_ call: CAPPluginCall) {
        let receipt = Bundle.main.appStoreReceiptURL?.lastPathComponent
        call.resolve(["channel": receipt == "sandboxReceipt" ? "testflight" : "appstore"])
    }

    @objc func request(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let scene = UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .first { $0.activationState == .foregroundActive }
            guard let scene = scene else {
                call.resolve(["asked": false])
                return
            }
            if #available(iOS 16.0, *) {
                AppStore.requestReview(in: scene)
            } else {
                SKStoreReviewController.requestReview(in: scene)
            }
            call.resolve(["asked": true])
        }
    }
}
