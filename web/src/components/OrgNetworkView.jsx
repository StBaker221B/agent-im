import Icon from "./Icon";
import OrgNetworkSection from "./OrgNetworkSection";

export default function OrgNetworkView({ canAdmin = true, onBack }) {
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
        {onBack && (
          <button type="button" className="ghost" onClick={onBack}>
            返回工作台
          </button>
        )}
      </header>
      <OrgNetworkSection canAdmin={canAdmin} />
    </section>
  );
}
