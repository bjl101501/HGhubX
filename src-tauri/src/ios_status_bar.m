#import <UIKit/UIKit.h>
#import <objc/runtime.h>

static char hgStatusBarStyleKey;

static UIStatusBarStyle hg_status_bar_style(UIViewController *controller, SEL _cmd) {
    NSNumber *style = objc_getAssociatedObject(controller, &hgStatusBarStyleKey);
    return style ? (UIStatusBarStyle)style.integerValue : UIStatusBarStyleDefault;
}

// Called on the main thread via with_webview. Tao controls visibility but inherits
// UIKit's default style. Never replace UIKit's method or override window traits:
// WKWebView must keep reporting the real system theme to prefers-color-scheme.
void hghubx_set_status_bar_theme(void *rawController, int dark) {
    UIViewController *controller = (__bridge UIViewController *)rawController;
    Class tao = objc_getClass("TaoUIViewController");
    if (!tao || ![controller isKindOfClass:tao]) return;

    static dispatch_once_t once;
    static BOOL installed;
    dispatch_once(&once, ^{
        SEL selector = @selector(preferredStatusBarStyle);
        Method method = class_getInstanceMethod(UIViewController.class, selector);
        if (method) {
            installed = class_addMethod(tao, selector, (IMP)hg_status_bar_style,
                                        method_getTypeEncoding(method));
        }
    });
    if (!installed) return;

    UIStatusBarStyle style = dark ? UIStatusBarStyleLightContent : UIStatusBarStyleDarkContent;
    objc_setAssociatedObject(controller, &hgStatusBarStyleKey, @(style), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    [controller setNeedsStatusBarAppearanceUpdate];
}
