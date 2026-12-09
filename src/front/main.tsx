import "./index.css";
import { mountDesktop } from "./desktop";
import { usesPhoneScreen } from "./lib/device";
import { mountPhone } from "./phone/PhoneApp";

if (usesPhoneScreen(window)) mountPhone();
else mountDesktop();
