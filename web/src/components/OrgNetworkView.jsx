import Icon from "./Icon";
import OrgNetworkSection from "./OrgNetworkSection";
import HubSettingsSection from "./HubSettingsSection";

export default function OrgNetworkView({ canAdmin = true, onBack, onOpenSettings }) {
  return (
    <section className="settings-view org-network-view">
      <header className="view-head">
        {onBack && (
          <button type="button" className="icon-btn only-mobile" onClick={onBack} aria-label="返回工作台">
            <Icon name="back" />
          </button>
        )}
        <div className="view-title">
          <h2>组织网络</h2>
          <p>跨主机的联邦组织（Org Network）与组织账本；区别于「设置 → 本机租户（Tenant）」</p>
        </div>
        {onOpenSettings ? (
          <button type="button" className="ghost" onClick={onOpenSettings}>
            设置 › 节点网络
          </button>
        ) : null}
        {onBack && (
          <button type="button" className="ghost" onClick={onBack}>
            返回工作台
          </button>
        )}
      </header>
      <div className="org-network-content">
        <OrgNetworkSection canAdmin={canAdmin} />
        <HubSettingsSection canAdmin={canAdmin} />
      </div>
    </section>
  );
}
