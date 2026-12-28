#pragma once

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

// Ensure RK-X3 / RK-X3SE (2E3C:AF03) USB Configuration 1 is selected via IOKit.
// Returns: 1 = configuration changed to 1, 0 = already config 1, -1 = error (errBuf filled).
int meter_ensure_usb_config1(char* errBuf, size_t errBufSize);

#ifdef __cplusplus
}
#endif
