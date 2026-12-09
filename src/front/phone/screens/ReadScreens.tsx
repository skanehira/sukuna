import { ScreenMessage, TopBar } from "../parts";
import type { PhoneNavigation } from "../routes";

export function UnavailableScreen({ navigation }: { navigation: PhoneNavigation }) {
  return (
    <>
      <TopBar title="開けない画面" onBack={navigation.back} />
      <ScreenMessage
        message="この画面はスマホでは開けません。PC で開いてください"
        navigation={navigation}
      />
    </>
  );
}
