#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>

// The return value is the system's SMAppServiceStatus. Negative results describe
// cases where asking the system isn't possible, or a requested change failed.
int aubridge_login_item(int action, long *errorCode) {
    @autoreleasepool {
        if (@available(macOS 13.0, *)) {
            NSURL *url = NSBundle.mainBundle.bundleURL;
            if (![url.pathExtension.lowercaseString isEqualToString:@"app"] ||
                !NSBundle.mainBundle.bundleIdentifier.length) return -1;
            NSNumber *readOnly = nil;
            if (![url getResourceValue:&readOnly forKey:NSURLVolumeIsReadOnlyKey error:nil])
                return -4;
            if (readOnly.boolValue || [url.path containsString:@"/AppTranslocation/"]) return -2;

            SMAppService *service = SMAppService.mainAppService;
            SMAppServiceStatus status = service.status;
            NSError *error = nil;
            BOOL success = YES;
            if (action == 1 && (status == SMAppServiceStatusNotRegistered ||
                                status == SMAppServiceStatusNotFound))
                success = [service registerAndReturnError:&error];
            else if (action == 2 && (status == SMAppServiceStatusEnabled ||
                                     status == SMAppServiceStatusRequiresApproval))
                success = [service unregisterAndReturnError:&error];
            else if (action == 3)
                [SMAppService openSystemSettingsLoginItems];
            status = service.status;
            // A concurrent change or an explicit user denial can already have
            // moved the service to its actual enabled / pending / off state.
            if (!success && !((action == 1 && (status == SMAppServiceStatusEnabled ||
                                               status == SMAppServiceStatusRequiresApproval)) ||
                              (action == 2 && status == SMAppServiceStatusNotRegistered))) {
                *errorCode = error.code;
                return -5;
            }
            return (int)status;
        }
        return -3;
    }
}
